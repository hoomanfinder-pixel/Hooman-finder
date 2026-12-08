import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DEFAULT_SOCIAL_IMAGE_ALT, DEFAULT_SOCIAL_IMAGE_PATH, DEFAULT_SOCIAL_IMAGE_URL } from "../src/lib/socialMetadata.js";
import { buildDogProfileMetadata } from "../src/lib/dogProfileSeo.js";
import { injectDogMetadata } from "../middleware.js";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

function jpegSizeAndHasExif(buffer) {
  assert.equal(buffer.readUInt16BE(0), 0xffd8);
  let position = 2;
  let hasExif = false;
  while (position < buffer.length) {
    if (buffer[position] !== 0xff) {
      position += 1;
      continue;
    }
    while (buffer[position] === 0xff) position += 1;
    const marker = buffer[position++];
    if (marker === 0xd9 || marker === 0xda) break;
    const length = buffer.readUInt16BE(position);
    if (marker === 0xe1 && buffer.toString("ascii", position + 2, position + 8) === "Exif\0\0") hasExif = true;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return { width: buffer.readUInt16BE(position + 5), height: buffer.readUInt16BE(position + 3), hasExif };
    }
    position += length;
  }
  throw new Error("JPEG dimensions were not found.");
}

test("default sharing metadata references the versioned Angel card while dog profiles keep their own photo", async () => {
  assert.equal(DEFAULT_SOCIAL_IMAGE_PATH, "/social-angel-1200x630-v1.jpg?v=1");
  assert.equal(DEFAULT_SOCIAL_IMAGE_URL, `https://hoomanfinder.com${DEFAULT_SOCIAL_IMAGE_PATH}`);
  const html = await read("../index.html");
  assert.equal((html.match(/https:\/\/hoomanfinder\.com\/social-angel-1200x630-v1\.jpg\?v=1/g) || []).length, 2);
  assert.match(html, /property="og:image:width" content="1200"/);
  assert.match(html, /property="og:image:height" content="630"/);
  assert.match(html, /rel="apple-touch-icon" sizes="180x180"/);
  assert.match(html, /href="\/favicon\.ico\?v=1"/);
  assert.match(await read("../middleware.js"), /image: DEFAULT_SOCIAL_IMAGE_URL/);
  assert.match(await read("../src/components/SEO.jsx"), /LEGACY_DEFAULT_IMAGES/);

  const dogImage = "https://cdn.rescuegroups.org/dogs/angel-profile.jpg";
  const dog = { id: "dog-1", name: "Milo", photo_url: dogImage, adoptable: true, availability_status: "available" };
  assert.equal(buildDogProfileMetadata(dog, dog.id).image, dogImage);
  const noPhoto = buildDogProfileMetadata({ ...dog, photo_url: null }, dog.id);
  assert.equal(noPhoto.image, DEFAULT_SOCIAL_IMAGE_URL);
  assert.equal(noPhoto.imageAlt, DEFAULT_SOCIAL_IMAGE_ALT);
});

test("sharing image is 1200 by 630 without EXIF, and generated icons have valid dimensions", async () => {
  const jpeg = await readFile(new URL("../public/social-angel-1200x630-v1.jpg", import.meta.url));
  assert.deepEqual(jpegSizeAndHasExif(jpeg), { width: 1200, height: 630, hasExif: false });

  const touchIcon = await readFile(new URL("../public/apple-touch-icon.png", import.meta.url));
  assert.equal(touchIcon.toString("ascii", 1, 4), "PNG");
  assert.equal(touchIcon.readUInt32BE(16), 180);
  assert.equal(touchIcon.readUInt32BE(20), 180);

  const faviconPng = await readFile(new URL("../public/favicon-96.png", import.meta.url));
  assert.equal(faviconPng.readUInt32BE(16), 96);
  assert.equal(faviconPng.readUInt32BE(20), 96);

  const ico = await readFile(new URL("../public/favicon.ico", import.meta.url));
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 1);
  assert.equal(ico.readUInt8(6), 96);
  assert.equal(ico.readUInt8(7), 96);
  assert.equal(ico.readUInt32LE(18), 22);
  assert.equal(ico.toString("ascii", 23, 26), "PNG");
});

test("server metadata preserves custom dog photos and avoids applying default-card dimensions to them", () => {
  const shell = `<head><meta property="og:image" content="old.jpg" /><meta property="og:image:alt" content="old" /><meta property="og:image:width" content="1200" /><meta property="og:image:height" content="630" /><meta property="og:image:type" content="image/jpeg" /><meta name="twitter:image" content="old.jpg" /></head>`;
  const dogMetadata = {
    title: "Milo for Adoption | Hooman Finder",
    description: "Meet Milo.",
    canonicalUrl: "https://hoomanfinder.com/dog/1",
    image: "https://cdn.rescuegroups.org/dogs/milo.jpg",
    imageAlt: "Milo, adoptable dog",
    noindex: false,
  };
  const dogHtml = injectDogMetadata(shell, dogMetadata);
  assert.match(dogHtml, /property="og:image" content="https:\/\/cdn\.rescuegroups\.org\/dogs\/milo\.jpg"/);
  assert.match(dogHtml, /name="twitter:image" content="https:\/\/cdn\.rescuegroups\.org\/dogs\/milo\.jpg"/);
  assert.doesNotMatch(dogHtml, /og:image:(?:width|height|type)/);

  const defaultHtml = injectDogMetadata(shell, {
    ...dogMetadata,
    image: DEFAULT_SOCIAL_IMAGE_URL,
    imageAlt: DEFAULT_SOCIAL_IMAGE_ALT,
  });
  assert.match(defaultHtml, /og:image:width/);
  assert.match(defaultHtml, /og:image:height/);
});

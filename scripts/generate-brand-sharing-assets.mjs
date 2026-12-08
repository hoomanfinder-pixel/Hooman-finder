import { readFile, writeFile } from "node:fs/promises";
import { chromium } from "playwright";

const angelBytes = await readFile(new URL("../public/founder-angel-hero-1122.webp", import.meta.url));
const logoBytes = await readFile(new URL("../public/logo-180.png", import.meta.url));
const toDataUrl = (mime, bytes) => `data:${mime};base64,${bytes.toString("base64")}`;
const angel = toDataUrl("image/webp", angelBytes);
const logo = toDataUrl("image/png", logoBytes);

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 });
  await page.setContent(`
    <!doctype html><html><head><meta charset="utf-8"><style>
      * { box-sizing: border-box; }
      html, body { margin: 0; width: 1200px; height: 630px; overflow: hidden; }
      body { position: relative; background: #fff9ef; color: #163b52; font-family: "Avenir Next", "Arial Rounded MT Bold", Arial, sans-serif; }
      .blue-field { position:absolute; right:-95px; top:-96px; width:690px; height:830px; background:#dceff5; border-radius:46% 54% 40% 60% / 43% 43% 57% 57%; transform:rotate(-7deg); }
      .blue-field::after { content:""; position:absolute; inset:34px; border:2px solid rgba(36,144,192,.16); border-radius:55% 45% 61% 39% / 43% 52% 48% 57%; }
      .logo-lockup { position:absolute; left:66px; top:38px; width:144px; height:125px; }
      .logo-top, .logo-bottom { position:absolute; left:0; width:144px; overflow:hidden; }
      .logo-top { top:0; height:84px; }
      .logo-bottom { top:85px; height:40px; }
      .logo-top img, .logo-bottom img { position:absolute; left:0; width:144px; height:auto; max-width:none; }
      .logo-top img { top:0; }
      .logo-bottom img { top:-91px; }
      .eyebrow { position:absolute; left:68px; top:199px; color:#176b91; font-size:17px; line-height:1; font-weight:800; letter-spacing:.105em; text-transform:uppercase; }
      h1 { position:absolute; left:62px; top:247px; width:620px; margin:0; color:#163b52; font-size:76px; line-height:.99; letter-spacing:-.045em; font-weight:850; }
      .underline { position:absolute; left:65px; top:430px; width:330px; height:15px; }
      .copy { position:absolute; left:68px; top:475px; color:#315b70; font-size:23px; font-weight:600; letter-spacing:-.01em; }
      .heart { position:absolute; left:578px; top:183px; color:#efa15d; font-size:31px; transform:rotate(12deg); }
      .angel { position:absolute; right:24px; bottom:-85px; height:690px; width:auto; max-width:535px; object-fit:contain; object-position:center bottom; filter: drop-shadow(0 16px 13px rgba(22,59,82,.11)); }
    </style></head><body>
      <div class="blue-field"></div>
      <div class="logo-lockup" aria-hidden="true">
        <div class="logo-top"><img src="${logo}" alt=""></div>
        <div class="logo-bottom"><img src="${logo}" alt=""></div>
      </div>
      <div class="eyebrow">Thoughtful dog matching</div>
      <h1>Find your<br>kind of dog.</h1>
      <svg class="underline" viewBox="0 0 330 15" aria-hidden="true"><path d="M3 10 C76 0, 171 15, 327 4" fill="none" stroke="#f1a264" stroke-width="5" stroke-linecap="round"/></svg>
      <div class="copy">A better beginning starts with a good fit.</div>
      <div class="heart" aria-hidden="true">♥</div>
      <img class="angel" src="${angel}" alt="">
    </body></html>
  `, { waitUntil: "load" });
  await page.evaluate(() => Promise.all([...document.images].map((image) => image.decode())));
  const imageBuffer = await page.screenshot({ type: "jpeg", quality: 92 });
  await writeFile(new URL("../public/social-angel-1200x630-v1.jpg", import.meta.url), imageBuffer);

  const appleIcon = await page.evaluate(async (logoData) => {
    const image = new Image();
    image.src = logoData;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = 180;
    canvas.height = 180;
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff9ef";
    context.fillRect(0, 0, 180, 180);
    const scale = Math.min(150 / image.width, 150 / image.height);
    const width = image.width * scale;
    const height = image.height * scale;
    context.drawImage(image, (180 - width) / 2, (180 - height) / 2, width, height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    return [...new Uint8Array(await blob.arrayBuffer())];
  }, logo);
  await writeFile(new URL("../public/apple-touch-icon.png", import.meta.url), Buffer.from(appleIcon));

  const squareFavicon = await page.evaluate(async (logoData) => {
    const image = new Image();
    image.src = logoData;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = 96;
    canvas.height = 96;
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff9ef";
    context.fillRect(0, 0, 96, 96);
    const scale = Math.min(82 / image.width, 82 / image.height);
    const width = image.width * scale;
    const height = image.height * scale;
    context.drawImage(image, (96 - width) / 2, (96 - height) / 2, width, height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    return [...new Uint8Array(await blob.arrayBuffer())];
  }, logo);
  const faviconPng = Buffer.from(squareFavicon);
  await writeFile(new URL("../public/favicon-96.png", import.meta.url), faviconPng);

  // ICO container with a standards-compliant embedded PNG image.
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  header.writeUInt8(96, 6);
  header.writeUInt8(96, 7);
  header.writeUInt8(0, 8);
  header.writeUInt8(0, 9);
  header.writeUInt16LE(1, 10);
  header.writeUInt16LE(32, 12);
  header.writeUInt32LE(faviconPng.length, 14);
  header.writeUInt32LE(header.length, 18);
  await writeFile(new URL("../public/favicon.ico", import.meta.url), Buffer.concat([header, faviconPng]));
} finally {
  await browser.close();
}

console.log("Generated the Angel social card, square Apple touch icon, and ICO favicon from approved local assets.");

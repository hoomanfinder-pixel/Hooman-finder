import { expect, expectDecodedImage, expectNoHorizontalOverflow, test } from "./support.js";
import { dogFixtures } from "./fixtures/dogs.js";

test("homepage distinguishes featured-dog loading, results, empty inventory, and errors", async ({
  page,
}) => {
  let responseMode = "pending";
  let releasePendingResponse;
  let notifyRequestStarted;
  const requestStarted = new Promise((resolve) => {
    notifyRequestStarted = resolve;
  });

  await page.route("**/rest/v1/dogs*", async (route) => {
    if (responseMode === "pending") {
      notifyRequestStarted();
      await new Promise((resolve) => {
        releasePendingResponse = resolve;
      });
      await route.fulfill({
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(dogFixtures),
      });
      return;
    }

    if (responseMode === "error") {
      await route.fulfill({
        status: 503,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "Temporary catalog failure" }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(responseMode === "empty" ? [] : dogFixtures),
    });
  });

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("status")).toContainText("Loading featured dogs");
  await requestStarted;

  responseMode = "results";
  releasePendingResponse();
  await expect(page.getByRole("link", { name: /Maple, an adoptable dog/ }).first()).toBeVisible();
  await expect(page.getByText("New adoptable dogs are added regularly.")).toHaveCount(0);

  responseMode = "error";
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByText("We could not load dogs right now.")).toBeVisible();
  await expect(page.getByText("New adoptable dogs are added regularly.")).toHaveCount(0);

  responseMode = "empty";
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByText("New adoptable dogs are added regularly.")).toBeVisible();
  await expect(page.getByText("We could not load dogs right now.")).toHaveCount(0);
});

test("homepage uses only a dog's own valid photos and excludes cards with no working image", async ({
  page,
}) => {
  const dogsWithPhotoFailures = [
    {
      ...dogFixtures[0],
      id: "e2e-dog-no-working-photo",
      name: "No Working Photo",
      photo_url: "https://broken.example/primary.jpg",
      photo_urls: ["https://broken.example/secondary.jpg"],
    },
    {
      ...dogFixtures[1],
      id: "e2e-dog-own-alternate-photo",
      name: "Own Alternate Photo",
      photo_url: "https://broken.example/alternate-primary.jpg",
      photo_urls: ["https://images.example.org/e2e/own-alternate.svg"],
    },
  ];

  await page.route("https://broken.example/**", (route) => route.abort("failed"));
  await page.route("**/rest/v1/dogs*", (route) =>
    route.fulfill({
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(dogsWithPhotoFailures),
    })
  );

  await page.goto("/", { waitUntil: "domcontentloaded" });

  await expect(
    page.getByRole("link", { name: "No Working Photo, an adoptable dog profile" })
  ).toHaveCount(0);
  const alternateCard = page.getByRole("link", {
    name: "Own Alternate Photo, an adoptable dog profile",
  });
  await expect(alternateCard).toBeVisible();
  await expectDecodedImage(
    alternateCard.getByRole("img", { name: "Own Alternate Photo, an adoptable dog" })
  );
});

test("warm mission statistic preserves its source and sits between the hero and adoptable dogs", async ({ page }) => {
  const viewports = [
    { width: 320, height: 720 },
    { width: 375, height: 812 },
    { width: 390, height: 844 },
    { width: 430, height: 932 },
    { width: 768, height: 1024 },
    { width: 1024, height: 900 },
    { width: 1440, height: 1000 },
  ];

  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.goto("/", { waitUntil: "domcontentloaded" });

    const story = page.getByTestId("adoption-stat-story");
    await expect(story.getByRole("heading", { name: "About every 99 seconds." })).toBeVisible();
    await expect(story).toContainText("On average, a shelter dog is euthanized in America.");
    await expect(story).toContainText("Choose adoption. Change a life.");
    await expect(story.getByRole("link", { name: /Shelter Animals Count 2025 Annual Data Report/ })).toHaveAttribute(
      "href",
      "https://www.shelteranimalscount.org/wp-content/uploads/2025-SAC-Annual-Data-Report-FINAL.pdf"
    );
    await expect(page.locator(".hf-stat-bubble, .hf-home-mission, .hf-mission-card")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Meet adoptable dogs." })).toBeVisible();
    const sections = await page.locator("main > section[aria-labelledby]").evaluateAll((items) =>
      items.map((section) => section.getAttribute("aria-labelledby"))
    );
    expect(sections.indexOf("adoption-stat-title")).toBe(sections.indexOf("home-hero-title") + 1);
    expect(sections.indexOf("adoptable-dogs-title")).toBe(sections.indexOf("adoption-stat-title") + 1);
    await expectNoHorizontalOverflow(page);
  }
});

test("mobile-first homepage stays readable, accessible, and overflow-free across target widths", async ({
  page,
  browserName,
}) => {
  const viewports = [
    { width: 320, height: 800 },
    { width: 340, height: 800 },
    { width: 359, height: 800 },
    { width: 360, height: 800 },
    { width: 361, height: 812 },
    { width: 375, height: 812 },
    { width: 390, height: 844 },
    { width: 400, height: 844 },
    { width: 414, height: 896 },
    { width: 430, height: 932 },
    { width: 480, height: 850 },
    { width: 560, height: 850 },
    { width: 639, height: 850 },
    { width: 640, height: 850 },
    { width: 680, height: 850 },
    { width: 768, height: 1024 },
    { width: 1024, height: 900 },
    { width: 1440, height: 1000 },
    { width: 1920, height: 1080 },
  ];

  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.evaluate(() => document.fonts.ready.then(() => true));

    await expect(
      page.getByRole("heading", { name: "Find your kind of dog." })
    ).toBeVisible();
    await expect(page.getByRole("img", { name: "Hooman Finder" }).first()).toBeVisible();

    const primaryCta = page.locator("[data-home-primary-cta]");
    await expect(primaryCta).toBeVisible();
    await expect(primaryCta).toHaveAttribute("href", "/quiz");
    const browseLink = page.getByRole("link", { name: "Browse adoptable dogs", exact: true });
    await expect(browseLink).toHaveAttribute("href", "/dogs");
    const ctaBox = await primaryCta.boundingBox();
    expect(ctaBox.y + ctaBox.height).toBeLessThanOrEqual(viewport.height);
    const headlineBox = await page.locator("#home-hero-title").boundingBox();
    const descriptionBox = await page.locator(".hf-editorial-description").boundingBox();
    expect(descriptionBox.y, `hero copy must clear the headline at ${viewport.width}px`).toBeGreaterThanOrEqual(headlineBox.y + headlineBox.height + 2);
    // Chromium can report a 44px layout as 43.999969px in viewport coordinates.
    // Keep the CSS minimum strict and also catch transforms that shrink the hit area.
    const browseHeight = await browseLink.evaluate(link => ({
      css: Number.parseFloat(getComputedStyle(link).height),
      rendered: link.getBoundingClientRect().height,
    }));
    const touchTarget = `browse link needs a 44px touch target at ${viewport.width}px`;
    expect(browseHeight.css, touchTarget).toBeGreaterThanOrEqual(44);
    expect(browseHeight.rendered + 0.0001, touchTarget).toBeGreaterThanOrEqual(44);
    const ctaContrast = await primaryCta.evaluate((element) => {
      const luminance = (hex) => {
        const rgb = hex.match(/[\da-f]{2}/gi).map((part) => parseInt(part, 16) / 255);
        const linear = rgb.map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
        return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
      };
      const toHex = (value) => `#${value.match(/[\d.]+/g).map((part) => Math.round(Number(part)).toString(16).padStart(2, "0")).join("")}`;
      const style = getComputedStyle(element);
      const background = luminance(toHex(style.backgroundColor));
      const foreground = luminance(toHex(style.color));
      return (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05);
    });
    expect(ctaContrast, "primary CTA text and background must meet WCAG AA").toBeGreaterThanOrEqual(4.5);

    const faceAndHeadlineOverlap = await page.evaluate(() => {
      const img = document.querySelector("[data-home-hero-photo] img");
      const headline = document.querySelector("#home-hero-title");
      const box = img.getBoundingClientRect();
      const cover = getComputedStyle(img).objectFit === "cover";
      const scale = cover
        ? Math.max(box.width / img.naturalWidth, box.height / img.naturalHeight)
        : Math.min(box.width / img.naturalWidth, box.height / img.naturalHeight);
      const renderedWidth = img.naturalWidth * scale;
      const renderedHeight = img.naturalHeight * scale;
      const objectPosition = getComputedStyle(img).objectPosition.split(" ");
      const imageLeft = box.left + (box.width - renderedWidth) * (parseFloat(objectPosition[0]) / 100);
      const imageTop = box.top + (box.height - renderedHeight) * (parseFloat(objectPosition[1]) / 100);
      const title = headline.getBoundingClientRect();
      const face = {
        left: imageLeft + renderedWidth * 0.2,
        right: imageLeft + renderedWidth * 0.8,
        top: imageTop + renderedHeight * 0.07,
        bottom: imageTop + renderedHeight * 0.47,
      };
      return title.left < face.right && title.right > face.left && title.top < face.bottom && title.bottom > face.top;
    });
    expect(faceAndHeadlineOverlap, `headline must leave the dog's face clear at ${viewport.width}px`).toBe(false);
    await expect(page.locator("[data-home-hero-photo] img")).toHaveJSProperty("complete", true);
    expect(await page.locator("[data-home-hero-photo] img").evaluate((img) => img.naturalWidth)).toBeGreaterThan(0);

    await expectNoHorizontalOverflow(page);
    await expect(page.getByRole("heading", { name: "Meet adoptable dogs." })).toBeVisible();

    if (viewport.width === 390) {
      await expect(page.locator('link[rel="icon"][type="image/png"]')).toHaveAttribute("sizes", "96x96");
      const sectionOrder = await page.locator("main > section[aria-labelledby]").evaluateAll(
        (sections) => sections.map((section) => section.getAttribute("aria-labelledby"))
      );
      expect(sectionOrder).toEqual([
        "home-hero-title",
        "adoption-stat-title",
        "adoptable-dogs-title",
        "how-it-works-title",
        "why-lifestyle-title",
        "trust-title",
        "final-cta-title",
      ]);
    }

    const carousel = page.getByRole("region", { name: "Featured adoptable dogs" });
    await expect(carousel).toBeVisible();
    const firstDog = page.getByRole("link", { name: /Maple, an adoptable dog profile/ }).first();
    await expect(firstDog).toBeVisible();
    await firstDog.focus();
    await expect(firstDog).toBeFocused();
    await expect(firstDog).toHaveAttribute("href", /^\/dog\//);
    await expect(firstDog).not.toContainText(/fit score/i);
    const firstDogCard = firstDog.locator("..");
    const officialListing = firstDogCard.getByRole("link", { name: "View official listing" });
    await expect(officialListing).toHaveAttribute("target", "_blank");
    await expect(officialListing).toHaveAttribute("href", /^https:\/\//);
    if (browserName === "webkit") {
      // Safari only tabs through links when the platform's full keyboard navigation setting is enabled.
      await officialListing.focus();
    } else {
      await page.keyboard.press("Tab");
    }
    await expect(officialListing).toBeFocused();

    if (viewport.width <= 430) {
      const dimensions = await carousel.evaluate((element) => ({
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
      }));
      expect(dimensions.scrollWidth).toBeGreaterThan(dimensions.clientWidth);

      if (viewport.width === 390) {
        const secondCard = page.locator("#homepage-dog-carousel > article").nth(1);
        const secondCardBox = await secondCard.boundingBox();
        expect(secondCardBox.x).toBeLessThan(viewport.width);
      }
    }

    await expect(
      page.getByRole("heading", { name: "Compatibility lives in the everyday details." })
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Your next chapter could have four paws." })
    ).toBeVisible();
    await expect(page.getByRole("heading", { name: "Clear about what we know." })).toBeVisible();
    await expect(page.getByText("public dog listings")).toBeVisible();
    await expect(page.getByText("shelters & rescues represented")).toBeVisible();
    await expect(page.getByText(/Snapshot:/)).toBeVisible();
    await expect(page.getByRole("link", { name: "View all dogs", exact: true })).toHaveAttribute(
      "href",
      "/dogs"
    );
    await expect(page.getByRole("link", { name: "Find My Match", exact: true })).toHaveAttribute(
      "href",
      "/quiz"
    );
    await expectNoHorizontalOverflow(page);
  }

  for (const width of [320, 340, 360, 375, 390, 430, 560, 640, 680]) {
    await page.setViewportSize({ width, height: 850 });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.addStyleTag({
      content: "#home-hero-title, .hf-editorial-description { font-family: Arial, sans-serif !important; letter-spacing: normal !important; }",
    });
    const headlineBox = await page.locator("#home-hero-title").boundingBox();
    const descriptionBox = await page.locator(".hf-editorial-description").boundingBox();
    expect(descriptionBox.y, `fallback-font hero copy must clear the headline at ${width}px`).toBeGreaterThanOrEqual(headlineBox.y + headlineBox.height + 2);
    const primaryCtaBox = await page.locator("[data-home-primary-cta]").boundingBox();
    expect(primaryCtaBox.y + primaryCtaBox.height, `fallback-font CTA must remain visible at ${width}px`).toBeLessThanOrEqual(850);
  }
});

test("homepage content remains visible when reduced motion is requested", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/", { waitUntil: "domcontentloaded" });

  await expect(page.getByRole("heading", { name: "Find your kind of dog." })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Meet adoptable dogs." })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Your next chapter could have four paws." })).toBeVisible();
});

test("final homepage CTA features the responsive Libby portrait with readable button states", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/", { waitUntil: "domcontentloaded" });

  const image = page.getByTestId("libby-brand-portrait");
  await image.scrollIntoViewIfNeeded();
  await expect(image).toHaveAttribute("alt", /Libby, the family's rescue dog.*not an adoption listing/);
  await expect(image).toHaveAttribute("srcset", "/libby-soccer-768.webp 768w, /libby-soccer-1200.webp 1200w");
  const imageDetails = await image.evaluate((element) => ({
    loaded: element.complete && element.naturalWidth > 0,
    ratio: element.naturalWidth / element.naturalHeight,
    objectFit: getComputedStyle(element).objectFit,
  }));
  expect(imageDetails.loaded).toBe(true);
  expect(imageDetails.ratio).toBeCloseTo(1.5, 2);
  expect(imageDetails.objectFit).toBe("contain");

  const action = page.getByRole("link", { name: "Find My Match", exact: true });
  const contrast = async () => action.evaluate((element) => {
    const luminance = (rgb) => {
      const channels = rgb.match(/[\d.]+/g).map(Number).map((value) => value / 255);
      const linear = channels.map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
      return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
    };
    const style = getComputedStyle(element);
    const foreground = luminance(style.color);
    const background = luminance(style.backgroundColor);
    return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
  });
  expect(await contrast()).toBeGreaterThanOrEqual(4.5);
  await action.hover();
  expect(await contrast()).toBeGreaterThanOrEqual(4.5);
  await page.keyboard.press("Tab");
  await action.focus();
  expect(await contrast()).toBeGreaterThanOrEqual(4.5);
});

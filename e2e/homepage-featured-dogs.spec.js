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

test("sourced adoption-stat bubble replaces the standalone mission card", async ({ page }) => {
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

    const bubble = page.getByTestId("hero-stat-bubble");
    await expect(bubble).toContainText("About every 99 seconds.");
    await expect(bubble).toContainText("On average, a shelter dog is euthanized in America.");
    await expect(bubble).toContainText("Choose adoption. Change a life.");
    const portrait = page.locator("[data-home-hero-photo] img");
    await expect(portrait).toHaveJSProperty("complete", true);
    expect(await portrait.evaluate((image) => image.naturalWidth)).toBeGreaterThan(0);
    await expect(bubble.getByRole("link", { name: /Shelter Animals Count 2025 Annual Data Report/ })).toHaveAttribute(
      "href",
      "https://www.shelteranimalscount.org/wp-content/uploads/2025-SAC-Annual-Data-Report-FINAL.pdf"
    );
    const statisticType = await bubble.evaluate((element) => ({
      lead: Number.parseFloat(getComputedStyle(element.querySelector(".hf-stat-bubble-number span")).fontSize),
      value: Number.parseFloat(getComputedStyle(element.querySelector(".hf-stat-bubble-number strong")).fontSize),
    }));
    expect(statisticType.lead).toBeLessThan(statisticType.value);
    await expect(page.locator(".hf-home-mission, .hf-mission-card")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Meet adoptable dogs." })).toBeVisible();

    const boxes = await page.evaluate(() => {
      const bubbleBox = document.querySelector("[data-testid='hero-stat-bubble']").getBoundingClientRect();
      const titleBox = document.querySelector("#home-hero-title").getBoundingClientRect();
      const supportBox = document.querySelector(".hf-editorial-support").getBoundingClientRect();
      const ctaBox = document.querySelector("[data-home-primary-cta]").getBoundingClientRect();
      const image = document.querySelector("[data-home-hero-photo] img");
      const imageBox = image.getBoundingClientRect();
      const scale = Math.min(imageBox.width / image.naturalWidth, imageBox.height / image.naturalHeight);
      const renderedWidth = image.naturalWidth * scale;
      const renderedHeight = image.naturalHeight * scale;
      const imageLeft = imageBox.left + (imageBox.width - renderedWidth) / 2;
      const imageTop = imageBox.top + (imageBox.height - renderedHeight) / 2;
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      let minX = canvas.width;
      let maxX = 0;
      let minY = canvas.height;
      let maxY = 0;
      for (let y = 0; y < canvas.height; y += 1) {
        for (let x = 0; x < canvas.width; x += 1) {
          if (pixels[(y * canvas.width + x) * 4 + 3] > 24) {
            minX = Math.min(minX, x);
            maxX = Math.max(maxX, x);
            minY = Math.min(minY, y);
            maxY = Math.max(maxY, y);
          }
        }
      }
      const dogBox = {
        left: imageLeft + minX * scale,
        right: imageLeft + maxX * scale,
        top: imageTop + minY * scale,
        bottom: imageTop + maxY * scale,
      };
      const faceBox = {
        left: imageLeft + renderedWidth * 0.2,
        right: imageLeft + renderedWidth * 0.8,
        top: imageTop + renderedHeight * 0.07,
        bottom: imageTop + renderedHeight * 0.47,
      };
      const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      return {
        bubble: { left: bubbleBox.left, right: bubbleBox.right, top: bubbleBox.top, bottom: bubbleBox.bottom },
        title: { left: titleBox.left, right: titleBox.right, top: titleBox.top, bottom: titleBox.bottom },
        support: { left: supportBox.left, right: supportBox.right, top: supportBox.top, bottom: supportBox.bottom },
        cta: { left: ctaBox.left, right: ctaBox.right, top: ctaBox.top, bottom: ctaBox.bottom },
        face: faceBox,
        dog: dogBox,
        image: { left: imageBox.left, right: imageBox.right, top: imageBox.top, bottom: imageBox.bottom, width: imageBox.width, height: imageBox.height },
        overlapsTitle: overlaps(bubbleBox, titleBox),
        overlapsSupport: overlaps(bubbleBox, supportBox),
        overlapsCta: overlaps(bubbleBox, ctaBox),
        overlapsFace: overlaps(bubbleBox, faceBox),
        overlapsDog: overlaps(bubbleBox, dogBox),
        viewportWidth: document.documentElement.clientWidth,
        viewportHeight: window.innerHeight,
      };
    });
    expect(boxes.bubble.left).toBeGreaterThanOrEqual(0);
    expect(boxes.bubble.right).toBeLessThanOrEqual(boxes.viewportWidth);
    expect(boxes.bubble.top).toBeGreaterThanOrEqual(0);
    expect(boxes.bubble.bottom).toBeLessThanOrEqual(boxes.viewportHeight);
    expect(boxes.overlapsTitle, `stat bubble must not collide with headline at ${viewport.width}px`).toBe(false);
    expect(boxes.overlapsSupport, `stat bubble must not obscure supporting copy at ${viewport.width}px: ${JSON.stringify(boxes)}`).toBe(false);
    expect(boxes.overlapsCta, `stat bubble must not obscure the primary CTA at ${viewport.width}px`).toBe(false);
    expect(boxes.overlapsFace, `stat bubble must not cover Angel's face at ${viewport.width}px: ${JSON.stringify(boxes)}`).toBe(false);
    expect(boxes.overlapsDog, `stat bubble must not cover Angel at ${viewport.width}px: ${JSON.stringify(boxes)}`).toBe(false);
    await expectNoHorizontalOverflow(page);

    if (viewport.width === 390) {
      const sectionOrder = await page.locator("main > section[aria-labelledby]").evaluateAll((sections) =>
        sections.map((section) => section.getAttribute("aria-labelledby"))
      );
      expect(sectionOrder).toEqual([
        "home-hero-title",
        "adoptable-dogs-title",
        "how-it-works-title",
        "why-lifestyle-title",
        "trust-title",
        "final-cta-title",
      ]);
    }
  }
});

test("mobile-first homepage stays readable, accessible, and overflow-free across target widths", async ({
  page,
}) => {
  const viewports = [
    { width: 320, height: 800 },
    { width: 375, height: 812 },
    { width: 390, height: 844 },
    { width: 430, height: 932 },
    { width: 768, height: 1024 },
    { width: 1024, height: 900 },
    { width: 1440, height: 1000 },
    { width: 1920, height: 1080 },
  ];

  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.goto("/", { waitUntil: "domcontentloaded" });

    await expect(
      page.getByRole("heading", { name: "Find your kind of dog." })
    ).toBeVisible();
    await expect(page.getByRole("img", { name: "Hooman Finder" }).first()).toBeVisible();

    const primaryCta = page.locator("[data-home-primary-cta]");
    await expect(primaryCta).toBeVisible();
    await expect(primaryCta).toHaveAttribute("href", "/quiz");
    await expect(
      page.getByRole("link", { name: "Browse adoptable dogs", exact: true })
    ).toHaveAttribute("href", "/dogs");
    const ctaBox = await primaryCta.boundingBox();
    expect(ctaBox.y + ctaBox.height).toBeLessThanOrEqual(viewport.height);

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
      const sectionOrder = await page.locator("main > section[aria-labelledby]").evaluateAll(
        (sections) => sections.map((section) => section.getAttribute("aria-labelledby"))
      );
      expect(sectionOrder).toEqual([
        "home-hero-title",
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
    await firstDog.press("Tab");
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
});

test("homepage content remains visible when reduced motion is requested", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/", { waitUntil: "domcontentloaded" });

  await expect(page.getByRole("heading", { name: "Find your kind of dog." })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Meet adoptable dogs." })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Your next chapter could have four paws." })).toBeVisible();
});

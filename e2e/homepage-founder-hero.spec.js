import { expect, expectDecodedImage, test } from "./support.js";

for (const viewport of [
  { width: 320, height: 800 },
  { width: 375, height: 812 },
  { width: 390, height: 844 },
  { width: 430, height: 932 },
  { width: 768, height: 1024 },
  { width: 1024, height: 900 },
  { width: 1440, height: 1000 },
]) {
  test(`Angel and Enzo have separate editorial roles at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/", { waitUntil: "domcontentloaded" });

    const hero = page.locator("[data-home-hero-photo]");
    const angel = hero.locator("img");
    await expect(page.locator("[data-hero-concept]")).toHaveAttribute("data-hero-concept", "movement");
    await expect(page.locator(".hf-editorial-wordmark")).toHaveCount(0);
    await expect(page.locator(".hf-match-signals")).toHaveCount(0);
    await expect(hero.locator("figcaption")).toHaveCount(0);
    await expect(angel).toBeVisible();
    await expect(angel).toHaveAttribute("alt", "Angel, the founder's childhood dog. This brand portrait is not an adoption listing.");
    await angel.evaluate(async (image) => image.decode());
    await page.evaluate(async () => {
      await Promise.all([...document.querySelectorAll(".hf-editorial-copy, .hf-editorial-support, .hf-editorial-dog")]
        .flatMap((element) => element.getAnimations())
        .map((animation) => animation.finished.catch(() => {})));
    });

    const imageDetails = await angel.evaluate((image) => {
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      context.drawImage(image, 0, 0);
      return {
        source: image.currentSrc,
        loaded: image.complete && image.naturalWidth > 0,
        cornerAlpha: context.getImageData(0, 0, 1, 1).data[3],
        subjectAlpha: context.getImageData(Math.floor(canvas.width * .5), Math.floor(canvas.height * .5), 1, 1).data[3],
        box: image.getBoundingClientRect().toJSON(),
        hero: document.querySelector(".hf-editorial-hero").getBoundingClientRect().toJSON(),
      };
    });
    expect(imageDetails.source).toContain("founder-angel-hero");
    expect(imageDetails.loaded).toBe(true);
    expect(imageDetails.cornerAlpha).toBe(0);
    expect(imageDetails.subjectAlpha).toBeGreaterThan(0);
    expect(imageDetails.box.height).toBeGreaterThan(0);
    expect(imageDetails.box.bottom).toBeLessThanOrEqual(imageDetails.hero.bottom + 1);

    const enzo = page.locator("[data-home-enzo-photo] img");
    await enzo.scrollIntoViewIfNeeded();
    await expect(enzo).toBeVisible();
    await expect(enzo).toHaveAttribute("alt", "Enzo, the founder's dog. This brand portrait is not an adoption listing.");
    await expectDecodedImage(enzo);
    expect(await enzo.getAttribute("src")).toContain("founder-enzo-lifestyle");

    const heroTitle = page.getByRole("heading", { name: "Find your kind of dog." });
    const cta = page.locator("[data-home-primary-cta]");
    await expect(heroTitle).toBeVisible();
    const titleFitsResponsiveLineCount = await heroTitle.evaluate((element) => {
      const style = getComputedStyle(element);
      const lineHeight = Number.parseFloat(style.lineHeight);
      const width = window.innerWidth;
      // Generic system-rounded fonts vary across OS/browser pairs. Keep a
      // compact three-line allowance on narrow phones/tablets while retaining
      // the two-line check at widths where all supported fonts fit the copy.
      const maxLines = width <= 390 || (width >= 681 && width <= 980) ? 3 : 2;
      return element.getBoundingClientRect().height <= lineHeight * (maxLines + 0.2);
    });
    expect(titleFitsResponsiveLineCount, `hero headline should remain compact at ${viewport.width}px`).toBe(true);
    await expect(cta).toHaveAttribute("href", "/quiz");
    await expect(cta).toBeVisible();
    if (viewport.width <= 430) {
      const menuToggle = page.getByRole("button", { name: "Open navigation menu" });
      const menuToggleBox = await menuToggle.boundingBox();
      expect(menuToggleBox.width).toBeGreaterThanOrEqual(44);
      expect(menuToggleBox.height).toBeGreaterThanOrEqual(44);
      await menuToggle.click();
      const menu = page.getByRole("navigation", { name: "Site navigation" });
      await expect(menu).toBeVisible();
      const menuBox = await menu.boundingBox();
      expect(menuBox.x).toBeGreaterThanOrEqual(0);
      expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(viewport.width);
      await page.keyboard.press("Escape");
      await expect(menuToggle).toBeFocused();
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    const ctaBox = await cta.boundingBox();
    expect(ctaBox.y + ctaBox.height).toBeLessThanOrEqual(viewport.height);

    const overlap = await page.evaluate(() => {
      const image = document.querySelector("[data-home-hero-photo] img");
      const title = document.querySelector("#home-hero-title");
      const box = image.getBoundingClientRect();
      const scale = Math.min(box.width / image.naturalWidth, box.height / image.naturalHeight);
      const width = image.naturalWidth * scale;
      const height = image.naturalHeight * scale;
      const pos = getComputedStyle(image).objectPosition.split(" ");
      const left = box.left + (box.width - width) * (parseFloat(pos[0]) / 100);
      const top = box.top + (box.height - height) * (parseFloat(pos[1]) / 100);
      const titleBox = title.getBoundingClientRect();
      const face = { left: left + width * .2, right: left + width * .8, top: top + height * .07, bottom: top + height * .47 };
      return titleBox.left < face.right && titleBox.right > face.left && titleBox.top < face.bottom && titleBox.bottom > face.top;
    });
    expect(overlap, `headline should leave Angel's face unobstructed at ${viewport.width}px`).toBe(false);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);

    if (viewport.width === 390) {
      const labels = await page.locator("main > section[aria-labelledby]").evaluateAll((sections) => sections.map((section) => section.getAttribute("aria-labelledby")));
      expect(labels.indexOf("adoptable-dogs-title")).toBeLessThan(labels.indexOf("why-lifestyle-title"));
      expect(labels.indexOf("trust-title")).toBeGreaterThan(labels.indexOf("adoptable-dogs-title"));
      const stats = await page.locator(".hf-inventory-snapshot").boundingBox();
      const listings = await page.locator("#homepage-dog-carousel").boundingBox();
      expect(stats.y).toBeGreaterThan(listings.y + listings.height);
    }
  });
}

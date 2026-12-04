import { expect, test } from "./support.js";

for (const concept of ["cinematic", "matching"]) {
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1440, height: 900 },
  ]) {
    test(`${concept} founder dog hero preserves image and CTA at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto(`/?hero=${concept}`, { waitUntil: "domcontentloaded" });

    const hero = page.locator("[data-home-hero-photo]");
    const dogs = hero.locator("img");
    await expect(page.locator("[data-hero-concept]")).toHaveAttribute("data-hero-concept", concept);
    await expect(page.locator(".hf-editorial-wordmark")).toHaveCount(0);
    await expect(dogs).toBeVisible();
    await expect(dogs).toHaveAttribute("alt", "Brand portrait of Angel and Enzo, the founder's dogs; they are not available adoption listings.");
    await expect(hero.locator("figcaption")).toHaveCount(0);
    if (concept === "matching") {
      const lifestyleSignals = page.getByRole("complementary", { name: "Lifestyle details that shape a search" });
      await expect(lifestyleSignals).toContainText("Home");
      await expect(lifestyleSignals).toContainText("Routine");
      await expect(lifestyleSignals).toContainText("Care");
      if (viewport.width < 1200) {
        await lifestyleSignals.evaluate(async (element) => {
          await Promise.all(element.getAnimations().map((animation) => animation.finished.catch(() => {})));
        });
        const [signals, description, actions, note] = await Promise.all([
          lifestyleSignals.boundingBox(),
          page.locator(".hf-editorial-description").boundingBox(),
          page.locator(".hf-editorial-actions").boundingBox(),
          page.locator(".hf-editorial-note").boundingBox(),
        ]);
        expect(signals.y).toBeGreaterThanOrEqual(description.y + description.height);
        expect(signals.y + signals.height).toBeLessThanOrEqual(actions.y);
        expect(actions.y + actions.height).toBeLessThanOrEqual(note.y);
      }
    } else {
      await expect(page.getByRole("complementary", { name: "Lifestyle details that shape a search" })).toHaveCount(0);
    }
    await dogs.evaluate(async (image) => {
      await image.decode();
      await Promise.all(image.getAnimations().map((animation) => animation.finished.catch(() => {})));
    });
    const imageDetails = await dogs.evaluate((image) => ({
      source: image.currentSrc,
      naturalWidth: image.naturalWidth,
      width: image.getBoundingClientRect().width,
      height: image.getBoundingClientRect().height,
      bottom: image.getBoundingClientRect().bottom,
      heroBottom: document.querySelector(".hf-editorial-hero").getBoundingClientRect().bottom,
      loaded: image.complete && image.naturalWidth > 0,
      alphaAtCorner: (() => {
        const canvas = document.createElement("canvas");
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        context.drawImage(image, 0, 0);
        return {
          corner: context.getImageData(0, 0, 1, 1).data[3],
          subject: context.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1).data[3],
        };
      })(),
    }));
    expect(imageDetails.loaded).toBe(true);
    expect(imageDetails.source).toContain("founder-dogs-hero");
    expect(imageDetails.naturalWidth).toBeGreaterThan(0);
    expect(imageDetails.alphaAtCorner.corner).toBe(0);
    expect(imageDetails.alphaAtCorner.subject).toBeGreaterThan(0);
    expect(imageDetails.width).toBeGreaterThan(0);
    expect(imageDetails.height).toBeGreaterThan(0);
    expect(imageDetails.bottom).toBeLessThanOrEqual(imageDetails.heroBottom);
    const heroTreatments = await page.evaluate(() => {
      const figure = document.querySelector("[data-home-hero-photo]");
      const image = figure.querySelector("img");
      return {
        warmRadialLight: getComputedStyle(figure, "::before").backgroundImage.includes("radial-gradient"),
        lowerEdgeMask: getComputedStyle(image).maskImage.includes("linear-gradient"),
      };
    });
    expect(heroTreatments.warmRadialLight).toBe(true);
    expect(heroTreatments.lowerEdgeMask).toBe(true);

    const primaryAction = page.locator("[data-home-primary-cta]");
    await expect(primaryAction).toBeVisible();
    const actionBounds = await primaryAction.boundingBox();
    expect(actionBounds.y + actionBounds.height).toBeLessThan(viewport.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    });
  }
}

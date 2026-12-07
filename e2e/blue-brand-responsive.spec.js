import { dogFixtures } from "./fixtures/dogs.js";
import { expect, test } from "./support.js";

test.use({ scenario: { dogs: dogFixtures } });

const routes = [
  ["quiz", "/quiz"],
  ["results", "/results"],
  ["browse", "/dogs"],
  ["saved dogs", "/saved"],
  ["dog profile", "/dog/e2e-dog-maple"],
];

for (const width of [320, 375, 390, 430, 768, 1024, 1440]) {
  for (const [pageName, route] of routes) {
    test(`${pageName} uses the shared blue theme without horizontal overflow at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: width < 600 ? 844 : 960 });
      await page.goto(route, { waitUntil: "domcontentloaded" });

      const pageRoot = page.locator(".hf-blue-page");
      await expect(pageRoot).toBeVisible();
      await expect.poll(() => pageRoot.evaluate((element) => getComputedStyle(element).getPropertyValue("--hf-brand-blue").trim()))
        .toBe("#2690c0");
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
        .toBe(true);
    });
  }
}

test("quiz progress track stays distinct from progress fill and primary action keeps readable contrast", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/quiz", { waitUntil: "domcontentloaded" });
  const progress = page.getByRole("progressbar", { name: "Essentials quiz progress" });
  await expect(progress).toBeVisible();
  const trackColor = await progress.evaluate((element) => getComputedStyle(element).backgroundColor);
  const fillColor = await progress.locator(".hf-quiz-progress-fill").evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(trackColor).not.toBe(fillColor);

  const primaryAction = page.getByRole("button", { name: "Continue" });
  const colors = await primaryAction.evaluate((element) => {
    const style = getComputedStyle(element);
    return { foreground: style.color, background: style.backgroundColor };
  });
  expect(colors).toEqual({ foreground: "rgb(255, 255, 255)", background: "rgb(23, 106, 141)" });
});

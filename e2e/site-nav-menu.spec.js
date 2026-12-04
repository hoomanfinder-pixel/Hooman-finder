import { expect, expectNoHorizontalOverflow, test } from "./support.js";
import { dogFixtures } from "./fixtures/dogs.js";

test.use({ scenario: { dogs: dogFixtures } });

const viewports = [320, 375, 390, 430];
const routes = ["/", "/dogs", "/about", `/dog/${dogFixtures[0].id}`];

for (const path of routes) {
  for (const width of viewports) {
    test(`mobile navigation stays in the viewport at ${width}px on ${path}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(path, { waitUntil: "domcontentloaded" });

      const trigger = page.getByRole("button", { name: "Open navigation menu" });
      await expect(trigger).toBeVisible();
      await trigger.click();

      const menu = page.getByRole("navigation", { name: "Site navigation" });
      await expect(menu).toBeVisible();
      const bounds = await menu.boundingBox();
      expect(bounds.x).toBeGreaterThanOrEqual(15);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width - 15);
      expect(bounds.y).toBeGreaterThanOrEqual(0);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(844);
      await expect(menu.getByRole("link", { name: "For shelters and rescues" })).toBeVisible();
      await expectNoHorizontalOverflow(page);
    });
  }
}

test("navigation supports arrow keys, Escape focus return, outside dismissal and route changes", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/dogs", { waitUntil: "domcontentloaded" });

  const trigger = page.getByRole("button", { name: "Open navigation menu" });
  await trigger.click();
  const menu = page.getByRole("navigation", { name: "Site navigation" });
  const browse = menu.getByRole("link", { name: "Browse dogs" });
  const saved = menu.getByRole("link", { name: "Saved dogs" });
  await expect(browse).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(saved).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open navigation menu" })).toBeFocused();

  await page.getByRole("button", { name: "Open navigation menu" }).click();
  await page.mouse.click(12, 500);
  await expect(page.getByRole("navigation", { name: "Site navigation" })).toHaveCount(0);

  await page.getByRole("button", { name: "Open navigation menu" }).click();
  await page.getByRole("navigation", { name: "Site navigation" })
    .getByRole("link", { name: "Saved dogs" }).click();
  await expect(page).toHaveURL(/\/saved$/);
  await expect(page.getByRole("navigation", { name: "Site navigation" })).toHaveCount(0);
});

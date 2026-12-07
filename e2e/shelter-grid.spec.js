import { dogFixtures } from "./fixtures/dogs.js";
import { expect, expectNoHorizontalOverflow, test } from "./support.js";

test.use({ scenario: { dogs: dogFixtures } });

test("shelter dog listings use the same compact responsive card grid", async ({ page }) => {
  for (const width of [320, 375, 390, 414, 430, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/shelter/e2e-shelter-1", { waitUntil: "domcontentloaded" });
    const grid = page.getByTestId("shelter-dog-grid");
    await expect(grid).toBeVisible();
    const columns = await grid.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length);
    expect(columns).toBe(width < 360 ? 1 : width >= 1280 ? 4 : width >= 1024 ? 3 : 2);
    await expectNoHorizontalOverflow(page);
  }
});

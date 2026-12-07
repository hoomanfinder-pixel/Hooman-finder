import { dogFixtures } from "./fixtures/dogs.js";
import { expect, expectNoHorizontalOverflow, test } from "./support.js";

test.use({ scenario: { dogs: dogFixtures } });

for (const viewport of [
  { width: 320, height: 760 },
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1440, height: 1000 },
]) {
  test(`${viewport.width}px browse filters remain accessible and overflow-free`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/dogs", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "Find adoptable dogs." })).toBeVisible();
    const filterButton = page.getByRole("button", { name: /filter/i });
    await expect(filterButton).toHaveAttribute("aria-expanded", "false");
    await filterButton.click();
    await expect(filterButton).toHaveAttribute("aria-expanded", "true");
    const filters = page.getByRole("region", { name: "Narrow your search" });
    await expect(filters).toBeVisible();
    for (const label of ["Hypoallergenic", "Potty trained", "Kids", "Cats", "Dogs"]) {
      await expect(filters.getByLabel(label)).toBeVisible();
    }
    await expectNoHorizontalOverflow(page);
  });
}

for (const width of [320, 375, 390, 430, 768, 1024, 1440]) {
  test(`browse skeleton and loaded grid use the same responsive columns at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    let releaseResponse;
    let signalRequest;
    const responseGate = new Promise((resolve) => { releaseResponse = resolve; });
    const requestSeen = new Promise((resolve) => { signalRequest = resolve; });
    await page.route("**/rest/v1/dogs**", async (route) => {
      signalRequest();
      await responseGate;
      await route.fallback();
    });

    try {
      const navigation = page.goto("/dogs", { waitUntil: "domcontentloaded" });
      await requestSeen;
      const skeleton = page.getByTestId("dog-grid-skeleton");
      await expect(skeleton).toBeVisible();
      const skeletonColumns = await skeleton.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length);
      releaseResponse();
      await navigation;
      const grid = page.getByTestId("dog-grid");
      await expect(grid).toBeVisible();
      const loadedColumns = await grid.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length);
      expect(loadedColumns).toBe(skeletonColumns);
      expect(loadedColumns).toBe(width < 360 ? 1 : width >= 1024 ? 3 : 2);
    } finally {
      releaseResponse();
    }
  });
}

test.describe("empty public catalog", () => {
  test.use({ scenario: { dogs: [] } });

  test("distinguishes unavailable public listings from an empty filter result", async ({ page }) => {
    await page.goto("/dogs", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "No adoptable dogs are available right now." })).toBeVisible();
    await expect(page.getByRole("link", { name: "Go to Hooman Finder home" })).toBeVisible();
    await expect(page.getByRole("button", { name: /filter/i })).toHaveAttribute("aria-expanded", "false");
  });
});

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
    await expect(page.getByRole("heading", { name: "Browse current adoptable rescue dogs." })).toBeVisible();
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

test.describe("empty public catalog", () => {
  test.use({ scenario: { dogs: [] } });

  test("distinguishes unavailable public listings from an empty filter result", async ({ page }) => {
    await page.goto("/dogs", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "No adoptable dogs are available right now." })).toBeVisible();
    await expect(page.getByRole("link", { name: "Go to Hooman Finder home" })).toBeVisible();
    await expect(page.getByRole("button", { name: /filter/i })).toHaveAttribute("aria-expanded", "false");
  });
});

import { expect, test } from "./support.js";
import { dogFixtures } from "./fixtures/dogs.js";

test.describe("mobile navigation motion", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("opens accessibly, closes on Escape, and keeps focus on its trigger", async ({ page }) => {
    await page.goto("/");
    const trigger = page.locator('button[aria-controls="hf-mobile-navigation"]');
    const menu = page.getByRole("navigation", { name: "Site navigation" });

    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await trigger.click();
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("link", { name: "Saved dogs" })).toHaveAttribute("href", "/saved");
    await expect(trigger).toHaveAttribute("aria-expanded", "true");

    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
  });
});

test("browse sections reveal as they enter view and remain visible with reduced motion", async ({ page }) => {
  await page.goto("/dogs");
  const browseHeading = page.getByRole("heading", { name: "Find adoptable dogs." });
  await expect(browseHeading).toBeVisible();
  await expect(browseHeading.locator("xpath=ancestor::section[1]")).toHaveClass(/is-visible/);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/dogs");
  await expect(page.getByRole("heading", { name: "Find adoptable dogs." })).toBeVisible();
  await expect(page.locator("[data-site-reveal]").first()).not.toHaveCSS("opacity", "0");
});

test.describe("profile gallery feedback", () => {
  const dog = {
    ...dogFixtures[0],
    photo_urls: ["https://images.example.org/e2e/Maple-second.svg?color=%23C7D4BB"],
  };
  test.use({ scenario: { dogs: [dog] } });

  test("changes photos through the accessible gallery controls", async ({ page }) => {
    await page.goto(`/dog/${dog.id}`);
    await expect(page.getByRole("heading", { name: "Maple", exact: true })).toBeVisible();
    const photo = page.getByRole("img", { name: "Maple, adoptable Labrador Retriever Mix" });
    const initialSource = await photo.getAttribute("src");
    await expect(page.getByRole("group", { name: "1 of 2 photos" })).toBeVisible();

    await page.getByRole("button", { name: "Show next photo of Maple" }).click();
    await expect(page.getByRole("group", { name: "2 of 2 photos" })).toBeVisible();
    await expect(photo).not.toHaveAttribute("src", initialSource);
  });
});

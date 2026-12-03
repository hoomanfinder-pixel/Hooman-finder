import { expect, expectNoHorizontalOverflow, test } from "./support.js";

const routes = [
  ["/about", "About Hooman Finder"],
  ["/contact", "Contact"],
  ["/privacy", "Privacy Policy"],
  ["/terms", "Terms and Disclaimer"],
  ["/shelters/join", "For Shelters & Rescues"],
  ["/page-that-does-not-exist", "Page not found"],
];

test("informational pages remain readable and overflow-free across phone, tablet, and desktop widths", async ({ page }) => {
  for (const [route, heading] of routes) {
    for (const width of [320, 390, 768, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(route, { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("heading", { name: heading, level: 1 })).toBeVisible();
      await expectNoHorizontalOverflow(page);
    }
  }
});

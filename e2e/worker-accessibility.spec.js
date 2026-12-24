import { test, expect } from "@playwright/test";

// Manually reviewed HF-009 synthetic proposal, kept independent of the production UI.
// No model output, external resource or production data is loaded at runtime.
test("synthetic save control exposes its name and pressed state to keyboard users", async ({ page }) => {
  await page.route("**/*", route => route.abort());
  await page.setContent(`
    <article><h2>Maple</h2><button type="button" aria-label="Save Maple" aria-pressed="false">♡</button></article>
    <script>
      function toggleSave(button) {
        button.setAttribute('aria-pressed', button.getAttribute('aria-pressed') === 'true' ? 'false' : 'true');
      }
      const button = document.querySelector("button");
      button.addEventListener("click", () => toggleSave(button));
    </script>
  `);
  const save = page.getByRole("button", { name: "Save Maple", exact: true });
  await expect(save).toHaveAttribute("type", "button");
  await expect(save).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Tab");
  await expect(save).toBeFocused();
  await page.keyboard.press("Space");
  await expect(save).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Enter");
  await expect(save).toHaveAttribute("aria-pressed", "false");
  await expect(save).toBeFocused();
  await save.click();
  await expect(save).toHaveAttribute("aria-pressed", "true");
});

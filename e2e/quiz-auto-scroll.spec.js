import { answerEssentialQuiz, expect, test } from "./support.js";

async function sampleCarouselHeight(locator) {
  return locator.evaluate((container) => new Promise((resolve) => {
    const samples = [];
    let frames = 0;
    let started = false;
    const sample = () => {
      samples.push(container.getBoundingClientRect().height);
      const transitions = container.getAnimations().filter((animation) => animation.transitionProperty === "height");
      started ||= transitions.length > 0;
      frames += 1;
      if ((started && transitions.every((animation) => animation.playState !== "running")) || frames > 100) {
        resolve(samples);
        return;
      }
      window.requestAnimationFrame(sample);
    };
    window.requestAnimationFrame(sample);
  }));
}

test("essential progress, explicit continuation, and completion actions are accurate", async ({ page }) => {
  await page.goto("/quiz?session=quiz-progress&mode=dealbreakers", { waitUntil: "domcontentloaded" });
  const progress = page.getByRole("progressbar", { name: "Essentials quiz progress" });
  await expect(progress).toHaveAttribute("aria-valuemin", "0");
  await expect(progress).toHaveAttribute("aria-valuemax", "5");
  await expect(progress).toHaveAttribute("aria-valuenow", "0");
  await expect(progress).toHaveAttribute("aria-valuetext", "Question 1 of 5; 0 answered");
  await expect(page.getByRole("button", { name: "Continue" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "See my matches", exact: true })).toHaveCount(0);
  await page.locator('[data-quiz-question="size_preference"] label').filter({ hasText: "Medium" }).click();
  await expect(progress).toHaveAttribute("aria-valuetext", "Question 1 of 5; 1 answered");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.locator('[data-quiz-question="age_preference"]')).toBeVisible();
  await expect(progress).toHaveAttribute("aria-valuenow", "1");
  await expect(page.getByRole("button", { name: "Back", exact: true })).toBeEnabled();
});

test("question carousel pairs outgoing and incoming cards and reverses naturally", async ({ page }) => {
  await page.goto("/quiz?session=quiz-card-turn&mode=dealbreakers", { waitUntil: "domcontentloaded" });
  const first = page.locator('[data-quiz-question="size_preference"]');
  await first.locator("label").filter({ hasText: "Medium" }).click();

  const continueButton = page.getByRole("button", { name: "Continue", exact: true });
  await continueButton.evaluate((button) => {
    const click = () => button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    click();
    click();
  });

  const second = page.locator('[data-quiz-question="age_preference"]');
  await expect(second).toBeVisible();
  await expect(second).toHaveAttribute("data-quiz-direction", "forward");
  await expect(page.locator('[data-quiz-motion-role="outgoing"]')).toHaveAttribute("aria-hidden", "true");
  await expect(page.locator('[data-quiz-motion-role="outgoing"]')).toHaveAttribute("inert", "");
  await expect(page.locator("[data-quiz-carousel] > .hf-quiz-carousel-card")).toHaveCount(2);
  await expect(page.getByRole("progressbar", { name: "Essentials quiz progress" })).toHaveAttribute("aria-valuenow", "1");
  await expect(page.locator('[data-quiz-question="kids_in_home"]')).toHaveCount(0);
  const forwardHeights = await sampleCarouselHeight(page.locator("[data-quiz-carousel]"));
  expect(forwardHeights.length).toBeGreaterThan(5);
  expect(forwardHeights[0]).toBeGreaterThan(forwardHeights.at(-1));
  expect(Math.max(...forwardHeights.slice(1).map((height, index) => Math.abs(height - forwardHeights[index])))).toBeLessThan(100);
  await second.evaluate(async (element) => {
    const turn = element.getAnimations().find((animation) => animation.animationName === "hf-quiz-carousel-in-forward");
    if (turn) await turn.finished;
  });

  await page.addStyleTag({ content: "[data-quiz-carousel] { --hf-quiz-carousel-duration: 920ms; }" });
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(first).toBeVisible();
  await expect(first).toHaveAttribute("data-quiz-direction", "backward");
  await expect(page.locator('[data-quiz-motion-role="outgoing"]')).toHaveAttribute("data-quiz-outgoing-question", "age_preference");
  await expect(first.getByRole("checkbox", { name: "Medium", exact: true })).toBeChecked();
  await expect(page.locator('[data-quiz-question="size_preference"]')).toHaveAttribute("data-quiz-direction", "backward");
  const backwardHeights = await sampleCarouselHeight(page.locator("[data-quiz-carousel]"));
  expect(backwardHeights.length).toBeGreaterThan(5);
  expect(backwardHeights[0]).toBeLessThan(backwardHeights.at(-1));
  expect(Math.max(...backwardHeights.slice(1).map((height, index) => Math.abs(height - backwardHeights[index])))).toBeLessThan(100);
  await first.evaluate(async (element) => {
    const turn = element.getAnimations().find((animation) => animation.animationName === "hf-quiz-carousel-in-backward");
    if (turn) await turn.finished;
  });
});

test("quiz keeps one compact progress hierarchy and a sticky accessible phone action row", async ({ page }) => {
  for (const width of [320, 375, 390, 430]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/quiz?session=quiz-mobile-layout-${width}&mode=dealbreakers`, { waitUntil: "domcontentloaded" });
    const question = page.locator('[data-quiz-question="size_preference"]');
    await expect(question.getByRole("heading", { name: "Preferred size" })).toBeVisible();
    await expect(page.getByText("Essentials", { exact: true })).toBeVisible();
    await expect(page.getByText("Question 1 of 5", { exact: true })).toHaveCount(1);
    await expect(page.getByText("Question 1", { exact: true })).toHaveCount(0);

    const tileBounds = await question.locator("label").evaluateAll((labels) => labels.map((label) => {
      const { x, y, width: w, height: h } = label.getBoundingClientRect();
      return { x, y, width: w, height: h };
    }));
    expect(tileBounds[0].x).toBeLessThan(tileBounds[1].x);
    expect(Math.abs(tileBounds[0].y - tileBounds[1].y)).toBeLessThan(2);
    expect(tileBounds[2].x).toBeLessThan(tileBounds[3].x);
    expect(Math.abs(tileBounds[2].y - tileBounds[3].y)).toBeLessThan(2);
    expect(tileBounds[4].width).toBeGreaterThan(tileBounds[0].width * 1.8);

    const footer = page.locator("footer");
    const footerBounds = await footer.boundingBox();
    expect(footerBounds).not.toBeNull();
    expect(footerBounds.y + footerBounds.height).toBeLessThanOrEqual(844);
    await expect(footer.getByRole("button", { name: "Continue", exact: true })).toBeDisabled();
    await expect(footer.getByText("Your answers save automatically")).toBeVisible();
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/quiz?session=quiz-scroll-context&mode=dealbreakers", { waitUntil: "domcontentloaded" });
  const sizeQuestion = page.locator('[data-quiz-question="size_preference"]');
  await expect(sizeQuestion.locator("label img")).toHaveCount(4);
  await expect.poll(() => sizeQuestion.locator("label img").evaluateAll((images) => images.every((image) => image.complete && image.naturalWidth > 0))).toBe(true);
  const sizeIllustrations = await sizeQuestion.locator("label img").evaluateAll((images) => images.map((image) => image.getAttribute("src")));
  expect(sizeIllustrations).toHaveLength(4);
  expect(new Set(sizeIllustrations).size).toBe(4);
  const illustrationHeights = await sizeQuestion.locator("label img").evaluateAll((images) => images.map((image) => image.getBoundingClientRect().height));
  expect(illustrationHeights[0]).toBeLessThan(illustrationHeights[1]);
  expect(illustrationHeights[1]).toBeLessThan(illustrationHeights[2]);
  expect(illustrationHeights[2]).toBeLessThan(illustrationHeights[3]);
  await page.locator('[data-quiz-question="size_preference"] label').filter({ hasText: "Medium" }).click();
  const continueButton = page.getByRole("button", { name: "Continue", exact: true });
  await expect(continueButton).toBeEnabled();
  expect((await continueButton.boundingBox()).width).toBeGreaterThanOrEqual(144);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.locator('[data-quiz-question="age_preference"]')).toBeVisible();
  const stickyHeaderBottom = await page.locator("header").evaluate((element) => element.getBoundingClientRect().bottom);
  const stageContextTop = await page.locator("[data-quiz-context]").evaluate((element) => element.getBoundingClientRect().top);
  expect(stageContextTop).toBeGreaterThanOrEqual(stickyHeaderBottom);
});

test("single-select answers persist across refresh and backward navigation", async ({ page }) => {
  await page.goto("/quiz?session=quiz-single&mode=refine", { waitUntil: "domcontentloaded" });
  const question = page.locator('[data-quiz-question="dog_social_preference"]');
  const selected = question.getByRole("radio", { name: "Selective is okay", exact: true });
  await question.locator("label").filter({ hasText: "Selective is okay" }).click();
  await expect(selected).toBeChecked();
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator('[data-quiz-question="first_time_owner"]')).toBeVisible();
  await expect(page.getByRole("progressbar", { name: "Personalize quiz progress" }))
    .toHaveAttribute("aria-valuetext", "Question 2 of 24; 1 answered");
  await expect.poll(() => page.evaluate((id) => JSON.parse(
    window.localStorage.getItem(`hoomanFinder.quizResponses.local.v1:${id}`)
  )?.dog_social_preference, "quiz-single")).toBe("selective_ok");
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.locator('[data-quiz-question="dog_social_preference"]')).toBeVisible();
  await expect(page.locator('[data-quiz-question="dog_social_preference"] input[type="radio"]:checked')).toHaveCount(1);
  await page.getByRole("button", { name: "← Back to essentials" }).click();
  await expect(page).toHaveURL(/mode=dealbreakers/);
});

test("multi-select supports multiple choices and mutually exclusive flexible answers", async ({ page }) => {
  await page.goto("/quiz?session=quiz-multi&mode=dealbreakers", { waitUntil: "domcontentloaded" });
  const question = page.locator('[data-quiz-question="size_preference"]');
  await question.locator("label").filter({ hasText: "Small" }).click();
  await question.locator("label").filter({ hasText: "Medium" }).click();
  await expect(question.getByRole("checkbox", { name: "Small", exact: true })).toBeChecked();
  await expect(question.getByRole("checkbox", { name: "Medium", exact: true })).toBeChecked();
  await question.locator("label").filter({ hasText: "Any size / flexible" }).click();
  await expect(question.getByRole("checkbox", { name: "Any size / flexible", exact: true })).toBeChecked();
  await expect(question.getByRole("checkbox", { name: "Small", exact: true })).not.toBeChecked();
  await expect(question.getByRole("checkbox", { name: "Medium", exact: true })).not.toBeChecked();
  await expect(page.getByRole("button", { name: "Continue" })).toBeEnabled();
});

test("household age choices and pet questions remain available in the original essential sequence", async ({ page }) => {
  await page.goto("/quiz?session=quiz-household&mode=dealbreakers", { waitUntil: "domcontentloaded" });
  for (const [currentId, answer, nextId] of [
    ["size_preference", "Medium", "age_preference"],
    ["age_preference", "Adult (2 to 6)", "kids_in_home"],
    ["kids_in_home", "Under 3", "pets_in_home"],
    ["pets_in_home", "Cats", "potty_requirement"],
  ]) {
    const currentQuestion = page.locator(`[data-quiz-question="${currentId}"]`);
    await expect(currentQuestion).toHaveAttribute("data-quiz-motion-role", "current");
    await currentQuestion.locator("label").filter({ hasText: answer }).click();
    await page.getByRole("button", { name: "Continue" }).click();
    const nextQuestion = page.locator(`[data-quiz-question="${nextId}"]`);
    await expect(nextQuestion).toBeVisible();
    await expect(nextQuestion).toHaveAttribute("data-quiz-motion-role", "current");
  }
  await expect(page.locator('[data-quiz-question="potty_requirement"]')).toBeVisible();
});

test("flexible preferences are saved with the original value and can advance deliberately", async ({ page }) => {
  await page.goto("/quiz?session=quiz-flexible&mode=dealbreakers", { waitUntil: "domcontentloaded" });
  await page.locator('[data-quiz-question="size_preference"] label').filter({ hasText: "Any size / flexible" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.locator('[data-quiz-question="age_preference"]')).toBeVisible();
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator('[data-quiz-question="size_preference"] input:checked')).toHaveValue("flexible");
});

test("personalization is an optional second stage and can transition directly to matches", async ({ page }) => {
  await page.goto("/quiz?session=quiz-stage&mode=dealbreakers", { waitUntil: "domcontentloaded" });
  await answerEssentialQuiz(page);
  await expect(page.getByRole("progressbar", { name: "Essentials quiz progress" })).toHaveAttribute("aria-valuetext", "Question 5 of 5; 5 answered");
  await page.getByRole("button", { name: "Personalize my matches", exact: true }).click();
  await expect(page).toHaveURL(/mode=refine/);
  await expect(page.locator('[data-quiz-question="dog_social_preference"]')).toBeVisible();
  await page.setViewportSize({ width: 320, height: 844 });
  const sectionNavigation = page.getByRole("navigation", { name: "Personalization sections" });
  await expect(page.getByText("Personalize", { exact: true })).toBeVisible();
  await expect(sectionNavigation.getByRole("button", { name: "Household & Compatibility, 0 of 4 answered" })).toBeVisible();
  await expect(sectionNavigation.getByRole("button", { name: "Behavior & Training, 0 of 6 answered" })).toBeVisible();
  await expect(sectionNavigation.getByRole("button", { name: "Care & Lifestyle, 0 of 14 answered" })).toBeVisible();
  expect(await sectionNavigation.evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(
    await sectionNavigation.evaluate((element) => element.clientWidth)
  );
  await expect(page.getByRole("button", { name: "Skip" })).toBeVisible();
  await page.getByRole("button", { name: "Skip" }).click();
  await expect(page.locator('[data-quiz-question="first_time_owner"]')).toBeVisible();
});

test("keyboard operation and reduced-motion preference remain supported", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/quiz?session=quiz-accessibility&mode=refine", { waitUntil: "domcontentloaded" });
  const answer = page.locator('[data-quiz-question="dog_social_preference"] input[type="radio"]').first();
  await answer.focus();
  await page.keyboard.press("Space");
  await expect(answer).toBeChecked();
  await expect.poll(() => page.locator('[data-quiz-question="dog_social_preference"] label[data-selected="true"]').evaluate((element) => getComputedStyle(element).animationName)).toBe("none");
  await page.getByRole("button", { name: "Continue" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-quiz-question="first_time_owner"]')).toBeVisible();
});

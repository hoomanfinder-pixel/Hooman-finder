import { advanceQuizToQuestion, answerEssentialQuiz, expect, test } from "./support.js";

const REFINE_QUESTION_IDS = [
  "dog_social_preference", "first_time_owner", "housing_type", "landlord_restrictions",
  "separation_anxiety_willingness", "crate_ok", "training_commitment_level", "reactivity_comfort",
  "behavior_tolerance", "noise_preference", "adoption_city", "adoption_travel_radius",
  "daily_walk_minutes", "weekend_activity_style", "energy_preference", "play_styles", "yard",
  "stairs", "alone_time", "allergy_sensitivity", "shedding_preference", "monthly_pet_budget_range",
  "medical_needs_ok", "medication_comfort",
];

async function answerCurrentQuestion(page, id) {
  const question = page.locator(`[data-quiz-question="${id}"]`);
  const textInput = question.getByRole("textbox");
  if (await textInput.count()) await textInput.fill("Detroit");
  else await question.locator("label").first().click();
}

test("results are available throughout resumable personalization and all 29 answers preserve matching outcomes", async ({ page }) => {
  const sessionId = "e2e-complete-lifestyle-journey";
  await page.goto(`/quiz?session=${sessionId}&mode=dealbreakers`, { waitUntil: "domcontentloaded" });
  await answerEssentialQuiz(page);

  await expect(page.getByRole("heading", { name: "Now for the good stuff." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Personalize my matches", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "See my matches", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "See my matches", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`results\\?session=${sessionId}&personalization=preliminary`));
  await expect(page.getByRole("heading", { name: "Meet your kind of dog." })).toBeVisible();
  await expect(page.getByText(/A first look based on your answers so far and available dog information/)).toBeVisible();
  const returnToPersonalization = page.getByRole("button", { name: "Refine my matches", exact: true });
  await expect(returnToPersonalization).toBeVisible();
  const storageKey = `hoomanFinder.quizResponses.local.v1:${sessionId}`;
  const readAnswers = () => page.evaluate((key) => JSON.parse(window.localStorage.getItem(key)), storageKey);
  const essentialIds = ["size_preference", "age_preference", "kids_in_home", "pets_in_home", "potty_requirement"];
  expect(Object.keys(await readAnswers()).sort()).toEqual(essentialIds.sort());

  await returnToPersonalization.click();
  await expect(page).toHaveURL(new RegExp(`quiz\\?session=${sessionId}&mode=refine$`));

  const progress = page.getByRole("progressbar", { name: "Personalize quiz progress" });
  await expect(progress).toHaveAttribute("aria-valuemax", "24");
  await expect(page.locator('[data-quiz-question="dog_social_preference"]')).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "See my matches", exact: true })).toBeVisible();
  await answerCurrentQuestion(page, REFINE_QUESTION_IDS[0]);
  await page.getByRole("button", { name: "See my matches", exact: true }).click();
  expect(await readAnswers()).toHaveProperty(REFINE_QUESTION_IDS[0]);
  expect(await readAnswers()).not.toHaveProperty(REFINE_QUESTION_IDS[1]);
  await page.getByRole("button", { name: "Refine my matches", exact: true }).click();
  await expect(page.locator(`[data-quiz-question="${REFINE_QUESTION_IDS[1]}"]`)).toBeVisible();
  await expect(progress).toHaveAttribute("aria-valuetext", "Question 2 of 24; 1 answered");
  expect(await readAnswers()).toHaveProperty(REFINE_QUESTION_IDS[0], "very_dog_friendly");

  await answerCurrentQuestion(page, REFINE_QUESTION_IDS[1]);
  await page.getByRole("button", { name: "See my matches", exact: true }).click();
  const twoAnswers = await readAnswers();
  expect(twoAnswers).toHaveProperty(REFINE_QUESTION_IDS[0]);
  expect(twoAnswers).toHaveProperty(REFINE_QUESTION_IDS[1]);
  expect(twoAnswers).not.toHaveProperty(REFINE_QUESTION_IDS[2]);
  await page.getByRole("button", { name: "Refine my matches", exact: true }).click();
  await expect(page.locator(`[data-quiz-question="${REFINE_QUESTION_IDS[2]}"]`)).toBeVisible();

  for (let index = 2; index < 5; index += 1) {
    await answerCurrentQuestion(page, REFINE_QUESTION_IDS[index]);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
  }
  await answerCurrentQuestion(page, REFINE_QUESTION_IDS[5]);
  await page.getByRole("button", { name: "See my matches", exact: true }).click();
  const severalAnswers = await readAnswers();
  for (const id of REFINE_QUESTION_IDS.slice(0, 6)) expect(severalAnswers).toHaveProperty(id);
  expect(severalAnswers).not.toHaveProperty(REFINE_QUESTION_IDS[6]);
  await page.getByRole("button", { name: "Refine my matches", exact: true }).click();
  await expect(page.locator(`[data-quiz-question="${REFINE_QUESTION_IDS[6]}"]`)).toBeVisible();
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator(`[data-quiz-question="${REFINE_QUESTION_IDS[6]}"]`)).toBeVisible();
  await expect(progress).toHaveAttribute("aria-valuetext", "Question 7 of 24; 6 answered");

  for (let index = 6; index < REFINE_QUESTION_IDS.length; index += 1) {
    const questionId = REFINE_QUESTION_IDS[index];
    const question = page.locator(`[data-quiz-question="${questionId}"]`);
    await expect(question).toBeVisible();
    await answerCurrentQuestion(page, questionId);
    if (index < REFINE_QUESTION_IDS.length - 1) {
      await page.getByRole("button", { name: "Continue", exact: true }).click();
    }
  }

  await expect(progress).toHaveAttribute("aria-valuetext", "Question 24 of 24; 24 answered");
  await expect(page.getByRole("button", { name: "Finish personalization", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "See my matches", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Finish personalization", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`results\\?session=${sessionId}&personalization=complete`));
  await expect(page.getByRole("heading", { name: "Meet your kind of dog." })).toBeVisible();

  const savedAnswers = await page.evaluate((id) => JSON.parse(
    window.localStorage.getItem(`hoomanFinder.quizResponses.local.v1:${id}`)
  ), sessionId);
  expect(Object.keys(savedAnswers).sort()).toEqual([
    "adoption_city", "adoption_travel_radius", "age_preference", "allergy_sensitivity", "alone_time",
    "behavior_tolerance", "crate_ok", "daily_walk_minutes", "dog_social_preference", "energy_preference",
    "first_time_owner", "housing_type", "kids_in_home", "landlord_restrictions", "medical_needs_ok",
    "medication_comfort", "monthly_pet_budget_range", "noise_preference", "pets_in_home", "play_styles",
    "potty_requirement", "reactivity_comfort", "separation_anxiety_willingness", "shedding_preference",
    "size_preference", "stairs", "training_commitment_level", "weekend_activity_style", "yard",
  ].sort());

  const resultOutcomes = () => page.locator(".hf-result-card").evaluateAll((cards) => cards.map((card) => ({
    name: card.querySelector("h2")?.textContent?.trim(),
    score: card.innerText.match(/Fit score:\s*\d+\/100/)?.[0] || "unscored",
  })));
  const outcomesBeforeResave = await resultOutcomes();
  await page.getByRole("button", { name: "Edit quiz", exact: true }).click();
  await advanceQuizToQuestion(page, "potty_requirement");
  await page.getByRole("button", { name: "Personalize my matches", exact: true }).click();
  await expect(page.locator('[data-quiz-question="dog_social_preference"] input:checked')).toHaveCount(1);
  await page.getByRole("button", { name: /^Update( Matches)?$/ }).first().click();
  await expect(page).toHaveURL(new RegExp(`results\\?session=${sessionId}&personalization=complete`));
  await expect(page.locator(".hf-result-card").first()).toBeVisible();
  expect(await page.evaluate((id) => JSON.parse(
    window.localStorage.getItem(`hoomanFinder.quizResponses.local.v1:${id}`)
  ), sessionId)).toEqual(savedAnswers);
  expect(await resultOutcomes()).toEqual(outcomesBeforeResave);
});

test("child ages keep mutually exclusive child-free and combined child-age choices available", async ({ page }) => {
  await page.goto("/quiz?session=e2e-conditional-household&mode=dealbreakers", { waitUntil: "domcontentloaded" });
  await page.locator('[data-quiz-question="size_preference"] label').filter({ hasText: "Any size / flexible" }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.locator('[data-quiz-question="age_preference"] label').filter({ hasText: "Any age / flexible" }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  const children = page.locator('[data-quiz-question="kids_in_home"]');
  await children.locator("label").filter({ hasText: "Under 3" }).click();
  await children.locator("label").filter({ hasText: "13+" }).click();
  await expect(children.getByRole("checkbox", { name: "Under 3", exact: true })).toBeChecked();
  await expect(children.getByRole("checkbox", { name: "13+", exact: true })).toBeChecked();
  await children.locator("label").filter({ hasText: "No children in the home" }).click();
  await expect(children.getByRole("checkbox", { name: "Under 3", exact: true })).not.toBeChecked();
  await expect(children.getByRole("checkbox", { name: "13+", exact: true })).not.toBeChecked();
});

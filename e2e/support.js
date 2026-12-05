import { test as base, expect } from "@playwright/test";
import { dogFixtures, shelterFixture } from "./fixtures/dogs.js";

async function mockSupabase(page, dogs) {
  const quizResponseRequests = [];

  await page.route("https://images.example.org/e2e/**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="100%" height="100%" fill="#F3C982" /></svg>',
    });
  });

  await page.route("**/rest/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const resource = url.pathname.split("/").pop();

    if (resource === "quiz_responses") {
      quizResponseRequests.push({ method: request.method(), url: request.url() });
      await route.abort("blockedbyclient");
      return;
    }

    if (resource === "shelters") {
      await route.fulfill({
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(shelterFixture),
      });
      return;
    }

    if (resource === "dogs") {
      const idFilter = url.searchParams.get("id");
      const dog = idFilter?.startsWith("eq.")
        ? dogs.find(({ id }) => idFilter === `eq.${id}`)
        : null;
      const selectedIds = idFilter?.startsWith("in.(")
        ? new Set(idFilter
            .slice(4, -1)
            .split(",")
            .map((value) => value.replace(/^"|"$/g, "")))
        : null;
      const selectedDogs = selectedIds
        ? dogs.filter(({ id }) => selectedIds.has(String(id)))
        : dogs;
      const wantsSingle = request.headers()["accept"]?.includes("vnd.pgrst.object");

      await route.fulfill({
        status: idFilter?.startsWith("eq.") && !dog ? 404 : 200,
        headers: {
          "content-type": "application/json",
          "content-range": `0-${Math.max(selectedDogs.length - 1, 0)}/${selectedDogs.length}`,
        },
        body: JSON.stringify(idFilter && wantsSingle ? dog || {} : dog ? [dog] : selectedDogs),
      });
      return;
    }

    await route.abort("blockedbyclient");
  });

  return quizResponseRequests;
}

export const test = base.extend({
  scenario: [{ dogs: dogFixtures }, { option: true }],
  page: async ({ page, scenario }, use) => {
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error));
    const quizResponseRequests = await mockSupabase(page, scenario.dogs);

    await use(page);

    expect(
      pageErrors.map((error) => error.message),
      "The page emitted an uncaught error"
    ).toEqual([]);
    expect(
      quizResponseRequests,
      "Anonymous flows must not send GET, POST, PATCH, or any other request to quiz_responses"
    ).toEqual([]);
  },
});

export { expect };

export async function expectDecodedImage(image) {
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((element) => element.naturalWidth))
    .toBeGreaterThan(0);
  await expect
    .poll(() => image.evaluate((element) => element.naturalHeight))
    .toBeGreaterThan(0);
}

export async function answerEssentialQuiz(
  page,
  {
    size = "Medium",
    age = "Adult (2 to 6)",
    children = "No children in the home",
    pets = "No other animals / not important",
    potty = "Doesn’t matter / I’m open to training",
  } = {}
) {
  const answers = [size, age, children, pets, potty];
  const questionIds = ["size_preference", "age_preference", "kids_in_home", "pets_in_home", "potty_requirement"];
  for (let index = 0; index < answers.length; index += 1) {
    const question = page.locator(`[data-quiz-question="${questionIds[index]}"]`);
    await question.locator("label").filter({ hasText: answers[index] }).click();
    if (index < answers.length - 1) await page.getByRole("button", { name: "Continue" }).click();
  }
  await expect(page.getByRole("progressbar", { name: "Essentials quiz progress" }))
    .toHaveAttribute("aria-valuetext", "Question 5 of 5; 5 answered");
}

export async function advanceQuizToQuestion(page, questionId) {
  for (let step = 0; step < 50; step += 1) {
    if (await page.locator('[data-quiz-question="' + questionId + '"]').count()) return;
    const currentTurn = page.locator("[data-quiz-turn]").first();
    if (await currentTurn.count()) {
      await currentTurn.evaluate(async (element) => {
        const turn = element.getAnimations().find((animation) =>
          animation.animationName.startsWith("hf-quiz-carousel-") && animation.playState === "running"
        );
        if (turn) await turn.finished.catch(() => {});
      });
    }
    if (await page.locator('[data-quiz-question="' + questionId + '"]').count()) return;
    const continueButton = page.getByRole("button", { name: "Continue" });
    if (await continueButton.isEnabled()) await continueButton.click();
    else if (await page.getByRole("button", { name: "Skip", exact: true }).isEnabled()) await page.getByRole("button", { name: "Skip", exact: true }).click();
    else throw new Error("Could not advance to quiz question " + questionId);
  }
  throw new Error("Quiz question " + questionId + " was not reached");
}

export async function completeEssentialQuiz(page, sessionId, answers = {}) {
  await page.goto(`/quiz?session=${sessionId}&mode=dealbreakers`, {
    waitUntil: "domcontentloaded",
  });
  await answerEssentialQuiz(page, answers);
  await page.getByRole("button", { name: "See my matches", exact: true }).click();

  await expect(page).toHaveURL(new RegExp(`/results\\?session=${sessionId}`));
  await expect(
    page.getByRole("heading", { name: "Meet your kind of dog." })
  ).toBeVisible();
}

export function getResultCard(page, dogName) {
  return page
    .getByRole("article", { name: new RegExp(`${dogName} match result`, "i") })
    .filter({ hasText: /Fit score:\s*\d+\/100/ })
    .first();
}

export async function openResultProfile(card) {
  const profileLink = card.getByRole("link", { name: /View profile for/i });
  await profileLink.focus();
  await expect(profileLink).toBeFocused();
  await profileLink.press("Enter");
}

export async function getCardPercentage(card) {
  const scoreLabel = card.getByText(/Fit score:\s*\d+\/100/).first();
  await expect(scoreLabel, "Expected a visible fit score on the result card").toBeVisible();
  const label = await scoreLabel.textContent();
  return Number.parseInt(label?.match(/Fit score:\s*(\d+)\/100/)?.[1] || "", 10);
}

export async function expectValidMatchPercentages(page) {
  const matchLabels = page.getByText(/Fit score:\s*\d+\/100/);
  await expect(matchLabels.first()).toBeVisible();
  const labels = await matchLabels.allTextContents();
  expect(labels.length).toBeGreaterThan(0);

  for (const label of labels) {
    const percentage = Number.parseInt(label.match(/Fit score:\s*(\d+)\/100/)?.[1] || "", 10);
    expect(percentage).toBeGreaterThanOrEqual(0);
    expect(percentage).toBeLessThanOrEqual(100);
  }
}

export async function expectNoBareProtocolLinks(page) {
  const malformedHrefs = await page.getByRole("link").evaluateAll((links) =>
    links
      .map((link) => link.getAttribute("href")?.trim())
      .filter((href) => href === "http://" || href === "https://")
  );
  expect(malformedHrefs).toEqual([]);
}

export async function expectNoHorizontalOverflow(page) {
  const dimensions = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    document: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }));

  expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport);
  expect(dimensions.body).toBeLessThanOrEqual(dimensions.viewport);
}

import { premiumResultCardDogs } from "./fixtures/dogs.js";
import { expect, expectNoHorizontalOverflow, getResultCard, test } from "./support.js";

async function openResultsWithAnswers(page, sessionId, answersById) {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.evaluate(
    ({ id, answers }) => {
      window.sessionStorage.setItem(
        `hoomanFinder.quizResponses.session.v1:${id}`,
        JSON.stringify(answers)
      );
      window.localStorage.setItem(
        `hoomanFinder.quizResponses.local.v1:${id}`,
        JSON.stringify(answers)
      );
      window.localStorage.setItem("hoomanFinderActiveQuizSession", id);
    },
    { id: sessionId, answers: answersById }
  );
  await page.goto(`/results?session=${sessionId}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Meet your kind of dog." })).toBeVisible();
}

test.use({ scenario: { dogs: premiumResultCardDogs } });

test("premium cards qualify scores and preserve evidence, cautions, order, and profile routes", async ({
  page,
}) => {
  await openResultsWithAnswers(page, "e2e-premium-result-cards", {
    size_preference: ["medium"],
    age_preference: ["adult"],
    children_in_home: ["under_3"],
    pets_in_home: ["dogs"],
    potty_requirement: "must_be_trained",
    housing_type: "apartment",
    yard: "no",
  });

  await expect(page.getByRole("article", { name: /match result/i })).toHaveCount(3);
  const cardNames = await page
    .getByRole("article", { name: /match result/i })
    .evaluateAll((cards) => cards.map((card) => card.getAttribute("aria-label")));
  expect(cardNames).toEqual([
    "Lumi match result",
    "Sage match result",
    "Cedar match result",
  ]);

  const lumi = getResultCard(page, "Lumi");
  const sage = getResultCard(page, "Sage");
  const cedar = getResultCard(page, "Cedar");

  await expect(lumi).toContainText("Estimated");
  await expect(sage).toContainText("Limited listing information");
  await expect(cedar.getByText("Important compatibility caution")).toBeVisible();
  await expect(cedar.getByRole("link", { name: "View profile for Cedar" })).toHaveAttribute(
    "href",
    /\/dog\/e2e-premium-caution/
  );
  await expect(page.getByText(/scores are not adoption odds/i)).toBeVisible();
  await expect(page.getByText(/Scores compare \d+ answered matching preferences/i)).toBeVisible();
  await expect(page.getByTestId("match-results-grid").locator(".hf-result-card")).toHaveCount(3);
});

test("ranked match cards arrive in a restrained stagger and honor reduced motion", async ({ page }) => {
  await openResultsWithAnswers(page, "e2e-result-reveal-motion", {
    size_preference: ["medium"],
    age_preference: ["adult"],
    children_in_home: ["under_3"],
    pets_in_home: ["dogs"],
    potty_requirement: "must_be_trained",
    housing_type: "apartment",
    yard: "no",
  });

  const cards = page.getByTestId("match-results-grid").locator(".hf-result-card");
  await expect(cards).toHaveCount(3);
  const entrance = await cards.evaluateAll((items) => items.map((card) => {
    const style = getComputedStyle(card);
    return {
      name: card.getAttribute("aria-label"),
      animation: style.animationName,
      delay: style.animationDelay,
      duration: style.animationDuration,
    };
  }));

  expect(entrance.map(({ name }) => name)).toEqual([
    "Lumi match result",
    "Sage match result",
    "Cedar match result",
  ]);
  expect(entrance.map(({ animation }) => animation)).toEqual(Array(3).fill("hf-result-card-enter"));
  expect(entrance.map(({ delay }) => delay)).toEqual(["0s", "0.055s", "0.11s"]);
  expect(entrance.map(({ duration }) => duration)).toEqual(Array(3).fill("0.46s"));

  await page.emulateMedia({ reducedMotion: "reduce" });
  const reducedMotionDuration = await cards.first().evaluate((card) => {
    const duration = getComputedStyle(card).animationDuration;
    const value = Number.parseFloat(duration);
    return duration.endsWith("ms") ? value : value * 1000;
  });
  expect(reducedMotionDuration).toBeLessThan(1);
});

test("save control is dog-specific, stateful, announced, and keeps the storage format", async ({
  page,
}) => {
  await openResultsWithAnswers(page, "e2e-premium-save", {
    size_preference: ["medium"],
    age_preference: ["adult"],
  });

  const lumi = getResultCard(page, "Lumi");
  const save = lumi.getByRole("button", { name: "Save Lumi" });
  await expect(save).toHaveAttribute("aria-pressed", "false");
  await save.click();
  await expect(lumi.getByRole("button", { name: "Remove Lumi from saved dogs" })).toHaveAttribute(
    "aria-pressed",
    "true"
  );
  await expect(lumi.getByRole("status")).toContainText("Lumi saved to your dogs.");
  await expect
    .poll(() => page.evaluate(() => window.localStorage.getItem("hooman_saved_dog_ids_v1")))
    .toBe('["e2e-premium-estimated"]');
});

test("preliminary results keep lifestyle progress compact and bring the first dog into view", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openResultsWithAnswers(page, "e2e-result-lifestyle-progress", {
    size_preference: ["medium"],
    age_preference: ["adult"],
    kids_in_home: ["no_children"],
    pets_in_home: ["none"],
    potty_requirement: "flexible",
    dog_social_preference: "flexible",
    first_time_owner: "yes",
  });

  await expect(page.getByText("Initial matches", { exact: true })).toBeVisible();
  await expect(page.getByText("Lifestyle profile")).toBeVisible();
  await expect(page.getByText("2 of 24", { exact: true })).toBeVisible();
  await expect(page.getByRole("progressbar", { name: "Lifestyle questionnaire progress" }))
    .toHaveAttribute("aria-valuetext", "2 of 24 lifestyle questions answered");
  await expect(page.getByRole("button", { name: "Refine my matches" })).toBeVisible();
  const firstMatchCard = page.getByRole("article", { name: /match result/i }).first();
  await expect(firstMatchCard).toBeVisible();
  const firstCard = await firstMatchCard.boundingBox();
  expect(firstCard?.y).toBeLessThan(844);
  await expectNoHorizontalOverflow(page);
});

for (const [label, viewport] of [
  ["320px mobile", { width: 320, height: 760 }],
  ["390px mobile", { width: 390, height: 844 }],
  ["tablet", { width: 768, height: 1024 }],
  ["desktop", { width: 1440, height: 900 }],
]) {
  test(`${label} cards avoid horizontal overflow`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openResultsWithAnswers(page, `e2e-premium-${viewport.width}`, {
      size_preference: ["medium"],
      age_preference: ["adult"],
      children_in_home: ["under_3"],
      pets_in_home: ["dogs"],
      potty_requirement: "must_be_trained",
      housing_type: "apartment",
      yard: "no",
    });
    await expectNoHorizontalOverflow(page);
    await expect(getResultCard(page, "Lumi")).toBeVisible();
  });
}

test.describe("qualified apartment caution on matching cards", () => {
  const doug = {
    ...premiumResultCardDogs[0],
    id: "e2e-doug-apartment-result",
    external_id: "e2e-doug-apartment-result",
    rescuegroups_id: "e2e-doug-apartment-result",
    name: "Doug",
    size: "Medium",
    age_years: 4,
    age_text: "4 years",
    description: "He can be vocal at times, so apartment living may not be the best fit.",
  };
  test.use({ scenario: { dogs: [doug] } });

  test("renders Doug's qualified shelter caution without labeling him incompatible", async ({ page }) => {
    await openResultsWithAnswers(page, "e2e-doug-apartment-result", {
      size_preference: ["medium"],
      age_preference: ["adult"],
      housing_type: "apartment",
      yard: "no",
    });

    const card = getResultCard(page, "Doug");
    await expect(card).toBeVisible();
    const note = card.getByRole("note");
    await expect(note).toBeVisible();
    await expect(note).toContainText("The shelter says apartment living may not be the best fit.");
    await expect(note).toContainText("Ask the shelter how this caution applies to your home.");
    await expect(page.getByText("Not compatible with apartment living", { exact: true })).toHaveCount(0);
  });
});

test.describe("results with no available listings", () => {
  test.use({ scenario: { dogs: [] } });

  test("explains the empty inventory state and offers useful next steps", async ({ page }) => {
    await openResultsWithAnswers(page, "e2e-no-available-result-dogs", {
      size_preference: ["medium"],
      age_preference: ["adult"],
      kids_in_home: ["no_children"],
      pets_in_home: ["none"],
      potty_requirement: "flexible",
    });

    await expect(page.getByRole("heading", { name: "No dogs are available to match right now." })).toBeVisible();
    await expect(page.getByRole("link", { name: "Browse dogs" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Refine my matches" })).toBeVisible();
  });
});

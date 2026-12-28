import {
  answerEssentialQuiz,
  expect,
  expectDecodedImage,
  getCardPercentage,
  getResultCard,
  openResultProfile,
  expectValidMatchPercentages,
  test,
} from "./support.js";
import { dogFixtures, shelterFixture } from "./fixtures/dogs.js";

const incrementalDogs = Array.from({ length: 30 }, (_, index) => ({
  ...dogFixtures[0],
  id: `e2e-incremental-${index}`,
  external_id: `e2e-incremental-${index}`,
  rescuegroups_id: `e2e-incremental-${index}`,
  name: index === 29 ? "Georgia Last Dog" : `Batch Dog ${String(index).padStart(2, "0")}`,
  placement_city: index === 29 ? "Atlanta" : "Detroit",
  placement_state: index === 29 ? "GA" : "MI",
  source_url: `https://greatlakesdogrescue.example.org/dogs/incremental-${index}`,
  adoption_url: `https://greatlakesdogrescue.example.org/dogs/incremental-${index}/apply`,
  created_at: new Date(Date.UTC(2026, 7, 1, 12, 0, index)).toISOString(),
}));

async function continueToQuizQuestion(page, questionId) {
  async function finishQuestionTurn() {
    const incomingCard = page.locator('[data-quiz-motion-role="incoming"]');
    if (await incomingCard.count()) await incomingCard.waitFor({ state: "detached" });
  }

  for (let step = 0; step < 40; step += 1) {
    await finishQuestionTurn();
    if (await page.locator(`[data-quiz-question="${questionId}"]`).count()) return;
    const continueButton = page.getByRole("button", { name: "Continue" });
    if (await continueButton.isEnabled()) {
      await continueButton.click();
      await finishQuestionTurn();
    } else if (await page.getByRole("button", { name: "Skip" }).count()) {
      await page.getByRole("button", { name: "Skip" }).click();
      await finishQuestionTurn();
    }
    else throw new Error(`Could not advance to quiz question ${questionId}`);
  }
  throw new Error(`Quiz question ${questionId} was not reached`);
}

async function chooseQuizAnswer(page, questionId, answer) {
  await page.locator(`[data-quiz-question="${questionId}"] label`).filter({ hasText: answer }).click();
}

test("homepage loads and navigates to the quiz", async ({ page }) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });

  await expect(
    page.getByRole("heading", { name: "Find your kind of dog." })
  ).toBeVisible();
  await page.locator("[data-home-primary-cta]").click();

  await expect(page).toHaveURL(/\/quiz$/);
  await expect(
    page.getByRole("heading", { name: "Find an adoptable dog that fits your lifestyle" })
  ).toBeVisible();
});

test("homepage navigates to browse dogs", async ({ page }) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "Browse adoptable dogs", exact: true }).click();

  await expect(page).toHaveURL(/\/dogs$/);
  await expect(
    page.getByRole("heading", { name: "Find adoptable dogs." }),
  ).toBeVisible();
  await expect(page.getByText("2 available dogs")).toBeVisible();
});

test("homepage preserves brand, attribution, profiles, and official adoption destinations", async ({
  page,
}) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });

  await expect(page.getByRole("img", { name: "Hooman Finder" }).first()).toHaveAttribute(
    "src",
    "/logo.png"
  );
  await expect(page.getByText(`Listed by ${shelterFixture.name}`).first()).toBeVisible();

  await page.getByRole("link", { name: "Maple, an adoptable dog profile" }).click();
  await expect(page).toHaveURL(/\/dog\/e2e-dog-maple$/);
  await expect(page.getByRole("heading", { name: "Maple", level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: "View official listing" })).toHaveAttribute(
    "href",
    dogFixtures[0].adoption_url
  );

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("link", { name: "About", exact: true }).click();
  await expect(page).toHaveURL(/\/about$/);
  await expect(page.getByRole("heading", { name: "About Hooman Finder" })).toBeVisible();
});

test("browse preserves prerendered dogs after a failed fetch and recovers on retry", async ({
  page,
}) => {
  const prerenderData = JSON.stringify({ dogs: [dogFixtures[0]] }).replace(/</g, "\\u003c");
  let retryRequested = false;
  let failedCatalogRequests = 0;
  let retryCatalogRequestObserved = false;

  await page.route("**/dogs", async (route) => {
    if (route.request().resourceType() !== "document") {
      await route.fallback();
      return;
    }

    const response = await route.fetch();
    const body = (await response.text()).replace(
      /<script id="hooman-prerender-data" type="application\/json">[\s\S]*?<\/script>/,
      `<script id="hooman-prerender-data" type="application/json">${prerenderData}</script>`
    );
    await route.fulfill({ response, body });
  });

  await page.route("**/rest/v1/dogs*", async (route) => {
    if (!retryRequested) {
      failedCatalogRequests += 1;
      await route.fulfill({
        status: 503,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "Temporary catalog failure" }),
      });
      return;
    }

    retryCatalogRequestObserved = true;
    await route.fallback();
  });

  await page.goto("/dogs", { waitUntil: "domcontentloaded" });

  const alert = page.getByRole("alert");
  await expect(alert).toContainText("We couldn't fully load the latest listings.");
  await expect(alert).toContainText("showing the valid listings that were already available");
  await expect(page.getByRole("heading", { name: "Maple" })).toBeVisible();
  await expect(page.getByText("1 available dogs")).toBeVisible();
  await expect(page.getByText("No dogs match those filters yet.")).toHaveCount(0);
  expect(failedCatalogRequests).toBeGreaterThan(0);

  retryRequested = true;
  await alert.getByRole("button", { name: "Retry loading listings" }).click();

  await expect.poll(() => retryCatalogRequestObserved).toBe(true);
  await expect(alert).toHaveCount(0);
  await expect(page.getByText("2 available dogs")).toBeVisible();
  await expect(page.getByRole("heading", { name: "River" })).toBeVisible();
});

test.describe("incremental dog lists", () => {
  test.use({ scenario: { dogs: incrementalDogs } });

  test("browse filters the complete inventory while mounting cards in batches", async ({ page }) => {
    await page.goto("/dogs", { waitUntil: "domcontentloaded" });

    const cards = page.locator('main a[href^="/dog/"]');
    await expect(page.getByText("30 available dogs")).toBeVisible();
    await expect(cards).toHaveCount(24);
    await expect(page.getByText("Showing 24 of 30 dogs")).toBeVisible();

    await page.getByRole("button", { name: "Load more dogs" }).focus();
    await page.keyboard.press("Enter");
    await expect(cards).toHaveCount(30);
    await expect(page.getByText("Showing 30 of 30 dogs")).toBeVisible();

    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByLabel("State").selectOption("GA");
    await expect(page.getByText("1 available dogs")).toBeVisible();
    await expect(cards).toHaveCount(1);
    await expect(page.getByRole("heading", { name: "Georgia Last Dog" })).toBeVisible();
  });

  test("results mount the first batch and load the next ranked batch", async ({ page }) => {
    await page.goto("/quiz?session=e2e-incremental-results&mode=dealbreakers", {
      waitUntil: "domcontentloaded",
    });
    await answerEssentialQuiz(page);
    await page.getByRole("button", { name: "See my matches" }).click();

    const cards = page.locator('main a[href^="/dog/"]');
    await expect(page.getByText("Showing 24 of 30 matches")).toBeVisible();
    await expect(cards).toHaveCount(24);
    await page.getByRole("button", { name: "Load more matches" }).click();
    await expect(cards).toHaveCount(30);
    await expect(page.getByText("Showing 30 of 30 matches")).toBeVisible();
  });
});

test("essential quiz reaches deterministic results with valid percentages", async ({ page }) => {
  await page.goto("/quiz?session=e2e-quiz-session&mode=dealbreakers", {
    waitUntil: "domcontentloaded",
  });

  await answerEssentialQuiz(page);
  await page.getByRole("button", { name: "See my matches", exact: true }).click();

  await expect(page).toHaveURL(/\/results\?session=e2e-quiz-session/);
  await expect(
    page.getByRole("heading", { name: "Meet your kind of dog." })
  ).toBeVisible();

  await expectValidMatchPercentages(page);
});

test("unchanged quiz payloads keep identical match outcomes after edit and re-save", async ({ page }) => {
  const sessionId = "e2e-identical-quiz-payload";
  await page.goto(`/quiz?session=${sessionId}&mode=dealbreakers`, { waitUntil: "domcontentloaded" });
  await answerEssentialQuiz(page);
  const readPayload = () => page.evaluate((id) => JSON.parse(
    window.localStorage.getItem(`hoomanFinder.quizResponses.local.v1:${id}`)
  ), sessionId);
  const readOutcomes = () => page.locator(".hf-result-card").evaluateAll((cards) => cards.map((card) => ({
    name: card.querySelector("h2")?.textContent?.trim(),
    outcome: card.innerText.match(/Fit score:\s*\d+\/100/)?.[0]
      || card.innerText.match(/Quiz needed|Limited listing information/)?.[0]
      || "unscored",
  })));
  const payloadBefore = await readPayload();

  await page.getByRole("button", { name: "See my matches" }).click();
  await expect(page.locator(".hf-result-card").first()).toBeVisible();
  const outcomesBefore = await readOutcomes();

  await page.getByRole("button", { name: "Edit quiz", exact: true }).click();
  await continueToQuizQuestion(page, "potty_requirement");
  await page.getByRole("button", { name: "Update Matches", exact: true }).click();
  await expect(page.locator(".hf-result-card").first()).toBeVisible();

  expect(await readPayload()).toEqual(payloadBefore);
  expect(await readOutcomes()).toEqual(outcomesBefore);
});

test("anonymous quiz stays local across refresh, results, profile, edit, and reset", async ({
  page,
}) => {
  const sessionId = "e2e-local-quiz";
  await page.goto(`/quiz?session=${sessionId}&mode=dealbreakers`, {
    waitUntil: "domcontentloaded",
  });

  await answerEssentialQuiz(page);
  await expect(page.getByText(/couldn.t save your quiz/i)).toHaveCount(0);

  const storedAnswers = await page.evaluate((id) => {
    const sessionKey = `hoomanFinder.quizResponses.session.v1:${id}`;
    const localKey = `hoomanFinder.quizResponses.local.v1:${id}`;
    return {
      session: JSON.parse(window.sessionStorage.getItem(sessionKey)),
      local: JSON.parse(window.localStorage.getItem(localKey)),
    };
  }, sessionId);
  expect(storedAnswers.session).toEqual(storedAnswers.local);
  expect(storedAnswers.local).toMatchObject({
    size_preference: ["medium"],
    age_preference: ["adult"],
    kids_in_home: ["no_children"],
    pets_in_home: ["none"],
    potty_requirement: "flexible",
  });

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("progressbar", { name: "Essentials quiz progress" })).toHaveAttribute("aria-valuetext", /5 answered/);
  await expect(page.locator('[data-quiz-question="size_preference"] input:checked')).toHaveValue("medium");

  await continueToQuizQuestion(page, "potty_requirement");
  await page.getByRole("button", { name: "Personalize my matches" }).click();
  await expect(page).toHaveURL(new RegExp(`session=${sessionId}&mode=refine`));
  await chooseQuizAnswer(page, "dog_social_preference", "Must be very dog-friendly");
  await expect(page.getByText(/couldn.t save your quiz/i)).toHaveCount(0);

  await page.getByRole("button", { name: "← Back to essentials" }).click();
  await expect(page.getByRole("progressbar", { name: "Essentials quiz progress" })).toHaveAttribute("aria-valuetext", /5 answered/);
  await continueToQuizQuestion(page, "potty_requirement");
  await page.getByRole("button", { name: "See my matches" }).click();
  await expect(page.getByRole("heading", { name: "Meet your kind of dog." })).toBeVisible();

  const mapleCard = getResultCard(page, "Maple");
  const resultsScore = await getCardPercentage(mapleCard);
  await openResultProfile(mapleCard);
  await expect(page).toHaveURL(new RegExp(`/dog/e2e-dog-maple\\?session=${sessionId}`));
  await expect(
    page.getByRole("button", {
      name: new RegExp(`Fit score: ${resultsScore}/100`, "i"),
    })
  ).toBeVisible();

  await page.getByRole("link", { name: /back to matches/i }).click();
  await page.getByRole("button", { name: "Edit quiz", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`session=${sessionId}&mode=dealbreakers&edit=1`));
  await expect(page.getByRole("progressbar", { name: "Essentials quiz progress" })).toHaveAttribute("aria-valuetext", /5 answered/);
  await continueToQuizQuestion(page, "potty_requirement");
  await page.getByRole("button", { name: "Personalize my matches" }).click();
  await expect(page).toHaveURL(new RegExp(`session=${sessionId}&mode=refine&edit=1`));
  await expect(page.locator('[data-quiz-question="dog_social_preference"] input:checked')).toHaveCount(1);

  await page.getByRole("button", { name: "← Back to essentials" }).click();
  await expect(page).toHaveURL(new RegExp(`session=${sessionId}&mode=dealbreakers`));
  await expect(page.getByRole("progressbar", { name: "Essentials quiz progress" })).toHaveAttribute("aria-valuetext", /5 answered/);

  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await page.getByRole("alertdialog", { name: "Confirm reset answers" })
    .getByRole("button", { name: "Reset", exact: true })
    .click();

  await expect(page).not.toHaveURL(new RegExp(`session=${sessionId}(?:&|$)`));
  await expect(page.getByRole("progressbar", { name: "Essentials quiz progress" })).toHaveAttribute("aria-valuetext", /0 answered/);
  await expect(page.locator('[data-quiz-question="size_preference"] input:checked')).toHaveCount(0);
  await expect(page.getByText(/couldn.t save your quiz/i)).toHaveCount(0);
});

test("edit drafts and all ten result filters persist without crossing quiz sessions", async ({
  page,
}) => {
  const sessionId = "e2e-edit-and-filter-state";
  await page.goto(`/quiz?session=${sessionId}&mode=dealbreakers`, {
    waitUntil: "domcontentloaded",
  });
  await answerEssentialQuiz(page);
  await continueToQuizQuestion(page, "potty_requirement");
  await page.getByRole("button", { name: "Personalize my matches" }).click();
  await chooseQuizAnswer(page, "dog_social_preference", "Must be very dog-friendly");
  await page.getByRole("button", { name: "See my matches", exact: true }).click();

  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await page.getByLabel("Shelter or rescue").selectOption({ label: "Great Lakes Dog Rescue (2)" });
  await page.getByLabel("State").selectOption("MI");
  await page.getByRole("combobox", { name: "Age", exact: true }).selectOption("adult");
  await page.getByLabel("Size").selectOption("Medium");
  await page.getByLabel("Energy").selectOption("Moderate");
  for (const label of ["Hypoallergenic", "Potty trained", "Kids", "Cats", "Dogs"]) {
    await page.getByText(label, { exact: true }).click();
  }

  const expectedFilters = {
    rescueFilter: "rescuegroups:e2e-org-1",
    stateFilter: "MI",
    ageFilter: "adult",
    sizeFilter: "Medium",
    energyFilter: "Moderate",
    hypoOnly: true,
    pottyOnly: true,
    kidsOnly: true,
    catsOnly: true,
    dogsOnly: true,
  };
  await expect.poll(() => page.evaluate(({ id, expected }) => {
    const key = `hoomanFinder.resultFilters.local.v1:${id}`;
    return JSON.stringify(JSON.parse(window.localStorage.getItem(key))) === JSON.stringify(expected);
  }, { id: sessionId, expected: expectedFilters })).toBe(true);

  await page.getByRole("button", { name: "Edit quiz", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`session=${sessionId}&mode=dealbreakers&edit=1`));
  await expect(page.getByRole("button", { name: "Update Matches", exact: true })).toBeVisible();
  await expect(page.getByRole("progressbar", { name: "Essentials quiz progress" })).toHaveAttribute("aria-valuetext", /5 answered/);
  await chooseQuizAnswer(page, "size_preference", "Any size / flexible");
  await page.getByRole("button", { name: "← Back to results", exact: true }).click();

  const answersAfterDiscard = await page.evaluate((id) => JSON.parse(
    window.localStorage.getItem(`hoomanFinder.quizResponses.local.v1:${id}`)
  ), sessionId);
  expect(answersAfterDiscard.size_preference).toEqual(["medium"]);
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await expect(page.getByLabel("Shelter or rescue")).toHaveValue("rescuegroups:e2e-org-1");
  await expect(page.getByLabel("State")).toHaveValue("MI");
  await expect(page.getByRole("combobox", { name: "Age", exact: true })).toHaveValue("adult");
  await expect(page.getByLabel("Size")).toHaveValue("Medium");
  await expect(page.getByLabel("Energy")).toHaveValue("Moderate");
  for (const label of ["Hypoallergenic", "Potty trained", "Kids", "Cats", "Dogs"]) {
    await expect(page.getByLabel(label)).toBeChecked();
  }

  await page.getByRole("button", { name: "Edit quiz", exact: true }).click();
  await chooseQuizAnswer(page, "size_preference", "Any size / flexible");
  await continueToQuizQuestion(page, "potty_requirement");
  await page.getByRole("button", { name: "Personalize my matches" }).click();
  await expect(page.locator('[data-quiz-question="dog_social_preference"] input:checked')).toHaveCount(1);
  await page.getByRole("button", { name: /^Update(?: Matches)?$/ }).click();

  const answersAfterUpdate = await page.evaluate((id) => JSON.parse(
    window.localStorage.getItem(`hoomanFinder.quizResponses.local.v1:${id}`)
  ), sessionId);
  expect(answersAfterUpdate.size_preference).toEqual(["flexible"]);
  expect(answersAfterUpdate.dog_social_preference).toBe("very_dog_friendly");

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await expect(page.getByLabel("Shelter or rescue")).toHaveValue("rescuegroups:e2e-org-1");
  await expect(page.getByLabel("State")).toHaveValue("MI");
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(page.getByLabel("State")).toHaveValue("all");

  const finalState = await page.evaluate((id) => ({
    answers: JSON.parse(window.localStorage.getItem(`hoomanFinder.quizResponses.local.v1:${id}`)),
    filters: JSON.parse(window.localStorage.getItem(`hoomanFinder.resultFilters.local.v1:${id}`)),
    otherSessionFilters: window.localStorage.getItem(
      "hoomanFinder.resultFilters.local.v1:e2e-unrelated-session"
    ),
  }), sessionId);
  expect(finalState.answers.size_preference).toEqual(["flexible"]);
  expect(finalState.filters).toEqual({
    rescueFilter: "all",
    stateFilter: "all",
    ageFilter: "all",
    sizeFilter: "all",
    energyFilter: "all",
    hypoOnly: false,
    pottyOnly: false,
    kidsOnly: false,
    catsOnly: false,
    dogsOnly: false,
  });
  expect(finalState.otherSessionFilters).toBeNull();
});

test("browse opens a complete dog profile and saved state survives reload", async ({ page }) => {
  await page.goto("/dogs", { waitUntil: "domcontentloaded" });

  await page.getByRole("link", { name: /Maple/ }).first().click();
  await expect(page).toHaveURL(/\/dog\/e2e-dog-maple/);
  await expect(page.getByText("A dog looking for a home")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Maple", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open larger photo of Maple" })).toBeVisible();
  const dogImage = page.getByRole("img", { name: /Maple, adoptable/i });
  await expect(dogImage).toHaveAttribute("src", dogFixtures[0].photo_url);
  await expectDecodedImage(dogImage);
  await expect(page.getByText(shelterFixture.name).first()).toBeVisible();
  await expectDecodedImage(page.getByRole("img", { name: `${shelterFixture.name} logo` }));

  const officialListing = page.getByRole("link", { name: "View official listing" });
  await expect(officialListing).toHaveAttribute(
    "href",
    "https://greatlakesdogrescue.example.org/dogs/maple/apply"
  );

  await page.getByRole("button", { name: "♡ Save" }).click();
  await expect(page.getByRole("button", { name: "♥ Saved" })).toBeVisible();

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: "♥ Saved" })).toBeVisible();
  await expect(dogImage).toHaveAttribute("src", dogFixtures[0].photo_url);
  await expectDecodedImage(dogImage);
});

test.describe("provider listing attribution", () => {
  const dog = { ...dogFixtures[0], shelter_website: "https://rescue.example.org/" };
  test.use({ scenario: { dogs: [dog] } });
  test("organization, profile and adoption destinations remain independent", async ({page}) => {
    const source = page.locator('a[href="https://rescue.example.org/"]:visible').first();
    for (const url of ["/","/dogs"]) {
      await page.goto(url);
      await expect(source).toContainText(shelterFixture.name);
      await expect(page.locator("a a")).toHaveCount(0);
      await source.click({ trial:true });
    }
    await page.getByRole("button",{name:"Save Maple",exact:true}).click();
    await expect(page.getByRole("button",{name:"Remove Maple from saved dogs"})).toBeVisible();
    await page.getByRole("link",{name:"View Maple's profile"}).click();
    await expect(page).toHaveURL(/\/dog\/e2e-dog-maple\?from=dogs$/);
    await expect(source).toContainText(shelterFixture.name);
    await expect(page.getByRole("link",{name:"View official listing"})).toHaveAttribute("href",dog.adoption_url);
  });
});

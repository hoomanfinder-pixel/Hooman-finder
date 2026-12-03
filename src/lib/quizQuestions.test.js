import test from "node:test";
import assert from "node:assert/strict";
import { ALL_QUESTIONS, QUIZ_MODES, getQuestionsForMode } from "./quizQuestions.js";

// Captured from the production question schema at 3e7fd142. This protects the
// full form and its stored answer values from disappearing behind UI changes.
const PRODUCTION_QUESTION_VALUES = [
  ["size_preference", "dealbreakers", ["small", "medium", "large", "extra_large", "flexible"]],
  ["age_preference", "dealbreakers", ["puppy", "adult", "senior", "flexible"]],
  ["kids_in_home", "dealbreakers", ["no_children", "under_3", "3_5", "6_9", "10_12", "13_plus", "children_visit"]],
  ["pets_in_home", "dealbreakers", ["dogs", "cats", "small_pets", "none", "not_sure"]],
  ["potty_requirement", "dealbreakers", ["must_be_trained", "preferred", "flexible"]],
  ["dog_social_preference", "refine", ["very_dog_friendly", "selective_ok", "only_dog", "flexible"]],
  ["first_time_owner", "refine", ["yes", "no", "not_sure"]],
  ["housing_type", "refine", ["apartment", "townhouse", "house", "other"]],
  ["landlord_restrictions", "refine", ["none", "weight_limit", "breed_restrictions", "not_sure"]],
  ["separation_anxiety_willingness", "refine", ["yes", "maybe", "no", "not_sure"]],
  ["crate_ok", "refine", ["yes", "maybe", "no", "not_sure"]],
  ["training_commitment_level", "refine", ["low", "medium", "high", "not_sure"]],
  ["reactivity_comfort", "refine", ["no", "mild_ok", "yes", "not_sure"]],
  ["behavior_tolerance", "refine", ["jumping", "barking", "chewing", "leash_pulling", "accidents", "flexible"]],
  ["noise_preference", "refine", ["alert_ok", "some_ok", "prefer_quiet", "need_very_quiet", "no_preference"]],
  ["adoption_city", "refine", []],
  ["adoption_travel_radius", "refine", ["10_miles", "25_miles", "50_miles", "100_miles", "anywhere_michigan", "no_preference"]],
  ["daily_walk_minutes", "refine", ["0_15", "15_30", "30_60", "60_plus", "not_sure"]],
  ["weekend_activity_style", "refine", ["homebody", "moderately_active", "outdoorsy", "not_sure"]],
  ["energy_preference", "refine", ["low", "moderate", "high", "flexible"]],
  ["play_styles", "refine", ["fetch_returns", "tug", "chase_flirt_pole", "scent_sniffing", "puzzle_brain_games", "social_play", "low_key_play", "no_preference"]],
  ["yard", "refine", ["yes", "no", "not_sure"]],
  ["stairs", "refine", ["none", "few", "many", "not_sure"]],
  ["alone_time", "refine", ["lt4", "4_6", "6_8", "8_plus", "not_sure"]],
  ["allergy_sensitivity", "refine", ["have_allergies", "mild_allergies", "no_allergies"]],
  ["shedding_preference", "refine", ["minimal", "moderate", "heavy_ok", "flexible"]],
  ["monthly_pet_budget_range", "refine", ["low", "medium", "high", "not_sure"]],
  ["medical_needs_ok", "refine", ["yes", "maybe", "no", "not_sure"]],
  ["medication_comfort", "refine", ["yes", "maybe", "no", "not_sure"]],
];

test("all production essential and deeper questions and answer values remain intact", () => {
  const actual = ALL_QUESTIONS.map(({ id, mode, options }) => [
    id,
    mode,
    options?.map(({ value }) => value) || [],
  ]);
  assert.deepEqual(actual, PRODUCTION_QUESTION_VALUES);
  assert.equal(actual.filter(([, mode]) => mode === QUIZ_MODES.DEALBREAKERS).length, 5);
  assert.equal(actual.filter(([, mode]) => mode === QUIZ_MODES.REFINE).length, 24);
});

test("no production question is hidden by a conditional rule in either quiz stage", () => {
  const conditionalIds = ALL_QUESTIONS.filter(({ showIf }) => typeof showIf === "function").map(({ id }) => id);
  assert.deepEqual(conditionalIds, []);
  assert.equal(getQuestionsForMode(QUIZ_MODES.DEALBREAKERS, {}).length, 5);
  assert.equal(getQuestionsForMode(QUIZ_MODES.REFINE, {}).length, 24);
  assert.equal(getQuestionsForMode(QUIZ_MODES.REFINE, { kids_in_home: ["under_3"], pets_in_home: ["cats"] }).length, 24);
});

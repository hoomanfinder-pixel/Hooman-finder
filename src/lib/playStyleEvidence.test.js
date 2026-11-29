import test from "node:test";
import assert from "node:assert/strict";
import { extractPlayStyleEvidence } from "./playStyleEvidence.js";
import { computeRankedMatches, RANKING_PREFERENCE_WEIGHTS } from "./matchingLogic.js";

test("specific dog-level play descriptions map only to the named quiz styles", () => {
  const evidence = extractPlayStyleEvidence("She loves fetch, tug toys, and scent games.");
  assert.deepEqual(evidence.styles, ["fetch_returns", "tug", "scent_sniffing"]);
  assert.equal(evidence.evidence_basis, "bio_explicit");
});

test("negative, generic, and other-dog play statements do not become positive style evidence", () => {
  assert.deepEqual(extractPlayStyleEvidence("She does not like fetch or tug.").styles, []);
  assert.deepEqual(extractPlayStyleEvidence("She doesn't like fetch, but loves tug toys.").styles, ["tug"]);
  assert.deepEqual(extractPlayStyleEvidence("She dislikes fetch, but enjoys fetch now.").styles, []);
  assert.deepEqual(extractPlayStyleEvidence("Other dogs enjoy puzzle toys.").styles, []);
  assert.deepEqual(extractPlayStyleEvidence("A playful, high-energy dog.").styles, []);
});

test("an explicit activity only breaks otherwise tied ranks and does not change compatibility metrics", () => {
  const dogs = [
    { id: "no-play-info", name: "Aster", size: "medium", age_years: 4, description: "Friendly dog looking for a home." },
    { id: "fetch-dog", name: "Bramble", size: "medium", age_years: 4, description: "Her foster enjoys playing fetch with her." },
  ];
  const answers = { size_preference: ["medium"], age_preference: ["adult"], play_styles: ["fetch_returns", "tug"] };
  const ranked = computeRankedMatches(dogs, answers);
  const withoutPlayPreference = computeRankedMatches(dogs, { size_preference: ["medium"], age_preference: ["adult"] });
  const fetchDog = ranked.find(({ dog }) => dog.id === "fetch-dog");
  const unknownDog = ranked.find(({ dog }) => dog.id === "no-play-info");

  assert.equal(RANKING_PREFERENCE_WEIGHTS.play_styles, 0.5);
  assert.equal(fetchDog.breakdown.rankingPreferenceScore, 0.25);
  assert.equal(unknownDog.breakdown.rankingPreferenceScore, 0);
  assert.equal(fetchDog.scorePct, withoutPlayPreference.find(({ dog }) => dog.id === "fetch-dog").scorePct);
  assert.equal(fetchDog.breakdown.evidenceCoveragePct, withoutPlayPreference.find(({ dog }) => dog.id === "fetch-dog").breakdown.evidenceCoveragePct);
  assert.equal(ranked[0].dog.id, "fetch-dog");
});

test("missing play evidence remains unknown and does not reduce eligibility", () => {
  const dog = { id: "quiet-listing", age_years: 4, size: "medium", description: "Friendly dog looking for a home." };
  const [match] = computeRankedMatches([dog], {
    size_preference: ["medium"], age_preference: ["adult"], play_styles: ["puzzle_brain_games"],
  });
  const [withoutPlayQuestion] = computeRankedMatches([dog], {
    size_preference: ["medium"], age_preference: ["adult"],
  });
  assert.equal(match.dog.id, "quiet-listing");
  assert.equal(match.breakdown.rankingPreferenceScore, 0);
  assert.equal(match.scorePct, withoutPlayQuestion.scorePct);
  assert.equal(match.breakdown.evidenceCoveragePct, withoutPlayQuestion.breakdown.evidenceCoveragePct);
});

test("flexible play preferences do not add scoring or evidence coverage", () => {
  const [match] = computeRankedMatches([
    { id: "flexible", description: "Enjoys fetch." },
  ], { play_styles: ["no_preference"] });
  assert.equal(match.breakdown.rankingPreferenceScore, 0);
});

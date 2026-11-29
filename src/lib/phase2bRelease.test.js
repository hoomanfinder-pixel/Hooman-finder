import assert from "node:assert/strict";
import test from "node:test";

import {
  compareRankedMatchRows,
  computeRankedMatches,
} from "./matchingLogic.js";

function row(name, scorePct, limitedInformation, coverageComponent) {
  return {
    dog: { name },
    scorePct,
    breakdown: { limitedInformation, coverageComponent, rawCompatibility: scorePct / 100 },
  };
}

test("evidence ordering is transitive, stays within the Good-fit band, and does not change match values", () => {
  const rows = [
    row("below", 69, true, 0.2),
    row("good limited high", 84, true, 0.35),
    row("good supported low", 70, false, 0.8),
    row("good supported high", 84, false, 0.9),
    row("strong limited", 85, true, 0.25),
    row("strong supported", 91, false, 0.95),
  ];
  for (const a of rows) for (const b of rows) for (const c of rows) {
    if (compareRankedMatchRows(a, b) <= 0 && compareRankedMatchRows(b, c) <= 0) {
      assert.ok(compareRankedMatchRows(a, c) <= 0, `${a.dog.name} <= ${b.dog.name} <= ${c.dog.name}`);
    }
  }
  assert.ok(compareRankedMatchRows(rows[2], rows[0]) < 0);
  assert.ok(compareRankedMatchRows(rows[3], rows[1]) < 0);
  assert.ok(compareRankedMatchRows(rows[4], rows[3]) < 0);
  assert.ok(compareRankedMatchRows(rows[1], rows[4]) > 0);
  assert.equal(rows[1].scorePct, 84);
  assert.equal(rows[1].breakdown.limitedInformation, true);
});

test("play interests add only a small tie preference, without changing score or eligibility", () => {
  const dogs = [
    { id: "a", name: "Alpha", description: "A gentle dog who enjoys walks." },
    { id: "z", name: "Zulu", description: "A gentle dog who loves playing fetch." },
  ];
  const answers = { size_preference: ["small"], play_styles: ["fetch_returns"] };
  const withPreference = computeRankedMatches(dogs, answers);
  const withoutPreference = computeRankedMatches(dogs, { size_preference: ["small"] });
  const byName = (rows) => new Map(rows.map((entry) => [entry.dog.name, entry]));
  const preferred = byName(withPreference);
  const baseline = byName(withoutPreference);

  assert.equal(withPreference[0].dog.name, "Zulu");
  for (const dog of dogs) {
    assert.equal(preferred.get(dog.name).scorePct, baseline.get(dog.name).scorePct);
    assert.equal(preferred.get(dog.name).breakdown.evidenceCoveragePct, baseline.get(dog.name).breakdown.evidenceCoveragePct);
    assert.equal(preferred.get(dog.name).breakdown.tierLabel, baseline.get(dog.name).breakdown.tierLabel);
    assert.equal(preferred.get(dog.name).breakdown.rankingPreferenceScore, dog.name === "Zulu" ? 0.5 : 0);
  }
  assert.equal(withPreference.length, withoutPreference.length);
  assert.deepEqual(
    new Set(withPreference.map(({ dog }) => dog.id)),
    new Set(withoutPreference.map(({ dog }) => dog.id))
  );
});

test("qualitative alone-time observations inform fit without claiming a numeric capacity", () => {
  const dog = {
    id: "observed-alone",
    description: "Her foster reports she was left alone for short periods and settled calmly.",
  };
  const [match] = computeRankedMatches([dog], {
    alone_time: "8_plus",
    energy_preference: "flexible",
  });
  const contribution = match.breakdown.contributions.find(({ questionId }) => questionId === "alone_time");
  assert.ok(contribution);
  assert.equal(contribution.rawCompatibility, 0.53);
  assert.match(contribution.explanation, /does not confirm your selected hours/i);

  const [unknown] = computeRankedMatches([{ id: "unknown" }], { alone_time: "8_plus" });
  assert.equal(unknown.breakdown.contributions.some(({ questionId }) => questionId === "alone_time"), false);
});

test("confirmed duration and contradictory distress remain authoritative", () => {
  const [match] = computeRankedMatches([{
    max_alone_hours: 2,
    description: "The shelter lists two hours; the foster reports panic when left alone.",
  }], { alone_time: "8_plus" });
  assert.equal(match.breakdown.contributions.some(({ questionId }) => questionId === "alone_time"), false);
  assert.equal(match.dog.max_alone_hours, 2);
});

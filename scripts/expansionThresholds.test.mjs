import test from "node:test";
import assert from "node:assert/strict";
import { REALISTIC_PROFILE_COUNT, buildRealisticMatchProfiles } from "./realistic-match-profiles.mjs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { evaluateExpansionThresholds, MATCH_SCENARIO_COUNT } = require("./expansionThresholds.cjs");

const row = overrides => ({ fetched:40, candidateable:40, verified:28, stateUncovered:true,
  gains:{suitable:69,strong:27,underserved:22}, scenarioCount:MATCH_SCENARIO_COUNT, ...overrides });

test("the standard 25-dog pathway remains available with its existing suitable and 70-percent gates", () => {
  assert.deepEqual(evaluateExpansionThresholds(row({fetched:40,candidateable:40,verified:28})),
    {eligible:true,pathway:"standard",reasons:[]});
});

test("an uncovered-state small source qualifies at the exact approved boundaries", () => {
  assert.deepEqual(evaluateExpansionThresholds(row({fetched:18,candidateable:15,verified:8,
    gains:{suitable:60,strong:20,underserved:20}})), {eligible:true,pathway:"small_uncovered_state",reasons:[]});
});

test("small-source eligibility uses candidateable records, not raw-filtered or operator-selected denominators", () => {
  assert.ok(evaluateExpansionThresholds(row({fetched:18,candidateable:17,verified:8,
    gains:{suitable:72,strong:28,underserved:28}})).reasons.includes("candidateable_share_below_50pct"));
  assert.ok(evaluateExpansionThresholds(row({fetched:18,candidateable:0,verified:0,
    gains:{suitable:72,strong:28,underserved:28}})).reasons.includes("candidateable_share_below_50pct"));
});

test("the impact exception fails if state coverage or any one impact dimension fails", () => {
  const candidate = row({fetched:18,candidateable:15,verified:8,gains:{suitable:72,strong:28,underserved:28}});
  assert.equal(evaluateExpansionThresholds({...candidate,stateUncovered:false}).eligible,false);
  for (const gains of [
    {suitable:59,strong:28,underserved:28},
    {suitable:72,strong:19,underserved:28},
    {suitable:72,strong:28,underserved:19},
  ]) assert.equal(evaluateExpansionThresholds({...candidate,gains}).eligible,false);
  assert.equal(evaluateExpansionThresholds({...candidate,verified:7}).eligible,false);
});

test("duplicate matching scenario counts and incompatible profile sets fail closed", () => {
  assert.equal(new Set(buildRealisticMatchProfiles().map(profile=>profile.id)).size,REALISTIC_PROFILE_COUNT);
  assert.equal(MATCH_SCENARIO_COUNT, REALISTIC_PROFILE_COUNT);
  assert.equal(evaluateExpansionThresholds(row({scenarioCount:REALISTIC_PROFILE_COUNT+1,
    gains:{suitable:129,strong:30,underserved:20}})).eligible,false);
  assert.equal(evaluateExpansionThresholds(row({gains:{suitable:20,strong:21,underserved:19}})).eligible,false);
  assert.equal(evaluateExpansionThresholds(row({gains:{suitable:30,strong:20,underserved:31}})).eligible,false);
});

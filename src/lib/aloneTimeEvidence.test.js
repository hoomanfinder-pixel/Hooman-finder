import test from "node:test";
import assert from "node:assert/strict";

import {
  classifyAloneTimeObservation,
  extractExplicitAloneHours,
  resolveAloneTimeEvidence,
} from "./aloneTimeEvidence.js";
import { computeRankedMatches } from "./matchingLogic.js";

test("numeric alone-time evidence requires an explicit duration and uses a cautious range bound", () => {
  assert.equal(extractExplicitAloneHours("Foster says she is left alone for 4 to 6 hours."), 4);
  assert.equal(extractExplicitAloneHours("He manages a normal workday alone."), null);
  assert.equal(extractExplicitAloneHours("She cannot be left alone for 8 hours."), null);
  assert.equal(extractExplicitAloneHours("She cannot be left alone for more than 2 hours."), 2);
});

test("other-dog and historical durations do not establish this dog's current capacity", () => {
  assert.equal(extractExplicitAloneHours("Other dogs can stay alone for 8 hours."), null);
  assert.equal(extractExplicitAloneHours("She used to be left alone for 8 hours at her previous home."), null);
  assert.equal(classifyAloneTimeObservation("My previous dog was independent and did well alone."), "unknown");
});

test("conflicting biography durations remain unresolved and require confirmation", () => {
  const dog = {
    description: "Her foster says she can be left alone for 4 hours. A prior note says she can be left alone for 8 hours.",
  };
  const resolved = resolveAloneTimeEvidence(dog);
  assert.equal(resolved.bioHours, null);
  assert.equal(resolved.bioDurationConflict, true);
  assert.equal(resolved.conflict, true);
  const [match] = computeRankedMatches([dog], { alone_time: "8_plus" });
  assert.equal(match.breakdown.contributions.some(({ questionId }) => questionId === "alone_time"), false);
  assert.match(match.breakdown.compatibilityCautions[0], /conflicting alone-time durations/);
});

test("a stated duration is not scored positively when the same bio describes separation distress", () => {
  const dog = {
    description: "Her foster says she can be left alone for 8 hours, but she has separation anxiety and panics when left alone.",
  };
  const resolved = resolveAloneTimeEvidence(dog);
  assert.equal(resolved.bioHours, 8);
  assert.equal(resolved.behaviorConflict, true);
  const [match] = computeRankedMatches([dog], { alone_time: "8_plus" });
  assert.equal(match.breakdown.contributions.some(({ questionId }) => questionId === "alone_time"), false);
  assert.match(match.breakdown.compatibilityCautions[0], /separation concerns/);
});

test("legacy qualitative-to-numeric values remain unverified and do not become match evidence", () => {
  const dog = {
    bio_max_alone_hours: 8,
    bio_max_alone_hours_label: "7-8",
    description: "A calm, crate-trained dog who is independent.",
    ai_traits: {
      max_alone_hours_estimate: {
        value: 8,
        confidence: 0.72,
        evidence_basis: "bio_explicit",
        evidence: "Bio explicitly states comfort alone for a normal workday.",
      },
    },
  };
  const resolved = resolveAloneTimeEvidence(dog);
  assert.equal(resolved.bioHours, null);
  assert.equal(resolved.legacyDurationUnverified, true);

  const [match] = computeRankedMatches([dog], { alone_time: "8_plus" });
  assert.equal(match.breakdown.contributions.some(({ questionId }) => questionId === "alone_time"), false);
  assert.match(match.breakdown.compatibilityCautions[0], /could not be verified/);
});

test("conflicting structured and biography durations are both visible and not positively scored", () => {
  const dog = {
    max_alone_hours: 8,
    bio_max_alone_hours: 6,
    description: "Foster reports she can be left alone for 6 to 8 hours.",
    ai_traits: { max_alone_hours_estimate: { value: 6, confidence: 0.88, evidence_basis: "bio_explicit" } },
  };
  const resolved = resolveAloneTimeEvidence(dog);
  assert.equal(resolved.structuredHours, 8);
  assert.equal(resolved.bioHours, 6);
  assert.equal(resolved.conflict, true);

  const [match] = computeRankedMatches([dog], { alone_time: "8_plus" });
  const alone = match.breakdown.contributions.find(({ questionId }) => questionId === "alone_time");
  assert.equal(alone, undefined);
  assert.match(match.breakdown.compatibilityCautions[0], /durations differ/);
});

test("explicit bio duration is estimated evidence and receives a confirmation caution", () => {
  const dog = {
    bio_max_alone_hours: 6,
    description: "Her foster says she can be left alone for 6 hours.",
    ai_traits: { max_alone_hours_estimate: { value: 6, confidence: 0.82, evidence_basis: "bio_explicit" } },
  };
  const resolved = resolveAloneTimeEvidence(dog);
  assert.equal(resolved.bioHours, 6);

  const [match] = computeRankedMatches([dog], { alone_time: "4_6" });
  const alone = match.breakdown.contributions.find(({ questionId }) => questionId === "alone_time");
  assert.equal(alone.source, "bio_explicit");
  assert.match(alone.explanation, /Biography-stated.*confirm the hours/);
  assert.match(match.breakdown.compatibilityCautions[0], /confirm that the dog can manage/);
});

test("purely unknown alone-time status stays unknown without adding an alarm-style caution", () => {
  const [match] = computeRankedMatches([{ description: "Friendly, calm dog." }], { alone_time: "8_plus" });
  assert.equal(match.breakdown.contributions.some(({ questionId }) => questionId === "alone_time"), false);
  assert.equal(match.breakdown.compatibilityCautions.length, 0);
});

test("alone-time observations distinguish independence, a claim, observation, concerns, distress, and unknown", () => {
  assert.equal(classifyAloneTimeObservation("An independent dog who settles on her own."), "general_independence");
  assert.equal(classifyAloneTimeObservation("The bio says she does well alone."), "alone_comfort_claim");
  assert.equal(classifyAloneTimeObservation("Foster reports she was left alone and settled calmly."), "observed_comfort");
  assert.equal(classifyAloneTimeObservation("He prefers someone home and is learning to be alone."), "separation_concern");
  assert.equal(classifyAloneTimeObservation("She panics and is destructive when left alone."), "significant_distress");
  assert.equal(classifyAloneTimeObservation("A friendly, calm dog."), "unknown");
});

test("qualitative observed comfort influences alone-time ranking without claiming duration capacity", () => {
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
  assert.ok(contribution.evidenceStrength < 0.5);
  assert.equal(contribution.rawCompatibility, 0.53);
  assert.match(contribution.explanation, /does not confirm your selected hours/);
  assert.match(match.breakdown.compatibilityCautions.join(" "), /does not establish the hours/);

  const [shortRoutineMatch] = computeRankedMatches([dog], { alone_time: "lt4" });
  const shortRoutineContribution = shortRoutineMatch.breakdown.contributions.find(({ questionId }) => questionId === "alone_time");
  assert.equal(shortRoutineContribution.rawCompatibility, 0.72);
});

test("explicit observed-alone biography evidence retains its source when an AI trait conflicts", () => {
  const [match] = computeRankedMatches([{
    id: "source-conflict",
    description: "Her foster reports she was left alone briefly and settled calmly.",
    ai_traits: { alone_time_observation: { value: "significant_distress", confidence: 0.95 } },
  }], { alone_time: "8_plus" });
  const contribution = match.breakdown.contributions.find(({ questionId }) => questionId === "alone_time");
  assert.equal(contribution.source, "bio_explicit");
  assert.match(contribution.explanation, /does not confirm your selected hours/);
});

test("general independence and unknown alone-time information do not score as routine compatibility", () => {
  for (const description of ["An independent dog who settles on her own.", "Friendly and calm."]) {
    const [match] = computeRankedMatches([{ description }], { alone_time: "8_plus" });
    assert.equal(match.breakdown.contributions.some(({ questionId }) => questionId === "alone_time"), false);
  }
});

test("separation concerns are not counted twice when adopter already declines separation needs", () => {
  const [match] = computeRankedMatches([
    { description: "She has separation anxiety and is working on alone time." },
  ], { alone_time: "6_8", separation_anxiety_willingness: "no" });
  assert.equal(match.breakdown.contributions.some(({ questionId }) => questionId === "alone_time"), false);
  assert.ok(match.breakdown.contributions.some(({ questionId }) => questionId === "separation_anxiety_willingness"));
});

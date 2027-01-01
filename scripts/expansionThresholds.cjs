const STANDARD_MINIMUM_VERIFIED = 25;
const STANDARD_MINIMUM_SUITABLE = 60;
const STANDARD_MINIMUM_SHARE_PERCENT = 70;

const SMALL_SOURCE_MINIMUM_VERIFIED = 8;
const SMALL_SOURCE_MINIMUM_SHARE_PERCENT = 50;
const SMALL_SOURCE_MINIMUM_SUITABLE = 60;
const SMALL_SOURCE_MINIMUM_STRONG = 20;
const SMALL_SOURCE_MINIMUM_UNDERSERVED = 20;
const MATCH_SCENARIO_COUNT = 128;

function evaluateExpansionThresholds({
  fetched,
  candidateable,
  verified,
  gains,
  stateUncovered,
  scenarioCount = MATCH_SCENARIO_COUNT,
} = {}) {
  const integers = [fetched, candidateable, verified, scenarioCount, gains?.suitable, gains?.strong, gains?.underserved];
  if (integers.some((value) => !Number.isSafeInteger(value) || value < 0) ||
      fetched < 1 || candidateable > fetched || verified > candidateable || scenarioCount < 1 ||
      scenarioCount !== MATCH_SCENARIO_COUNT || !gains || typeof gains !== "object" ||
      gains.suitable > scenarioCount || gains.strong > gains.suitable || gains.underserved > gains.suitable ||
      typeof stateUncovered !== "boolean") {
    return { eligible: false, pathway: null, reasons: ["invalid_threshold_evidence"] };
  }

  const standardReasons = [];
  if (verified < STANDARD_MINIMUM_VERIFIED) standardReasons.push("below_25_dogs");
  if (gains.suitable < STANDARD_MINIMUM_SUITABLE) standardReasons.push("below_60_scenarios");
  if (verified * 100 < fetched * STANDARD_MINIMUM_SHARE_PERCENT) standardReasons.push("verified_share_below_70pct");
  if (!standardReasons.length) return { eligible: true, pathway: "standard", reasons: [] };

  const smallReasons = [];
  if (!stateUncovered) smallReasons.push("small_source_requires_uncovered_state");
  if (verified < SMALL_SOURCE_MINIMUM_VERIFIED) smallReasons.push("below_8_dogs");
  if (candidateable === 0 || verified * 100 < candidateable * SMALL_SOURCE_MINIMUM_SHARE_PERCENT)
    smallReasons.push("candidateable_share_below_50pct");
  if (gains.suitable < SMALL_SOURCE_MINIMUM_SUITABLE) smallReasons.push("below_60_scenarios");
  if (gains.strong < SMALL_SOURCE_MINIMUM_STRONG) smallReasons.push("below_20_strong_scenarios");
  if (gains.underserved < SMALL_SOURCE_MINIMUM_UNDERSERVED) smallReasons.push("below_20_underserved_scenarios");
  if (!smallReasons.length) return { eligible: true, pathway: "small_uncovered_state", reasons: [] };

  return { eligible: false, pathway: null, reasons: [...new Set([...standardReasons, ...smallReasons])] };
}

// The signed report and the promotion verifier both require the original
// suitable count as well as the full set of measured gains.
function impactEvidence(fetched, candidateable, verified, stateUncovered, gains, pathway) {
  return { fetched, candidateable, verified, state_uncovered: stateUncovered,
    scenario_count: MATCH_SCENARIO_COUNT, suitable: gains.suitable, gains, pathway };
}

module.exports = {
  impactEvidence,
  evaluateExpansionThresholds,
  STANDARD_MINIMUM_VERIFIED,
  STANDARD_MINIMUM_SUITABLE,
  STANDARD_MINIMUM_SHARE_PERCENT,
  SMALL_SOURCE_MINIMUM_VERIFIED,
  SMALL_SOURCE_MINIMUM_SHARE_PERCENT,
  SMALL_SOURCE_MINIMUM_SUITABLE,
  SMALL_SOURCE_MINIMUM_STRONG,
  SMALL_SOURCE_MINIMUM_UNDERSERVED,
  MATCH_SCENARIO_COUNT,
};

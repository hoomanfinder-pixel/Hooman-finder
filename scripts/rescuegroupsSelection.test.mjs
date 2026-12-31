import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { assertPrivateOutput, selectOrganizations, stateCountsFromCoverage, US_STATES } = require("./select-rescuegroups-pilot.cjs");
const { qualification, sourceGeography } = require("./discover-rescuegroups-pilot.cjs");

const NOW = Date.parse("2026-11-29T12:00:00.000Z");
function coverageReport(overrides = {}) {
  return { generated_at: new Date(NOW).toISOString(), inventory: { public_dogs: 73, state_counts: { NC: 26, MN: 47, GA: 0, AL: 0, OH: 0 } }, ...overrides };
}
function org({ org_id, state, estimated_publishable_dogs = 80, score = 95, name = `Rescue ${org_id}`, ...rest }) {
  return {
    org_id, name, state, state_basis: "organization_directory", qualified: true,
    qualification_status: "qualified_for_manual_review", already_known: false,
    estimated_publishable_dogs, score, identity_issue_count: 0, duplicate_animal_count: 0,
    source_reliability_status: "unverified_new_source", rejection_reasons: [], ...rest,
  };
}
function discoveryReport(organizations) {
  return { generated_at: new Date(NOW).toISOString(), discovery: { status: "complete" }, organizations };
}

test("coverage report expands to all states and treats absent states as zero", () => {
  const counts = stateCountsFromCoverage(coverageReport());
  assert.equal(counts.size, 50);
  assert.equal(counts.get("GA"), 0);
  assert.equal(counts.get("MN"), 47);
  assert.equal(counts.get("AK"), 0);
});

test("accepts the actual verified weekly coverage report schema with all 50 state rows", () => {
  const stateInventory = US_STATES.map((state) => ({ state, public_dogs: 0 }));
  stateInventory.find((row) => row.state === "GA").public_dogs = 12;
  const report = {
    verification: { status: "verified", reference_timestamp: new Date(NOW).toISOString() },
    nationwide_coverage: { state_inventory: stateInventory },
  };
  const counts = stateCountsFromCoverage(report);
  assert.equal(counts.get("GA"), 12);
  assert.equal(counts.get("AL"), 0);
  assert.equal(counts.size, 50);
});

test("zero-inventory target states outrank thin states with preferred order as tie breaker", () => {
  const discovery = discoveryReport([
    org({ org_id: "nc", state: "NC", estimated_publishable_dogs: 60 }),
    org({ org_id: "oh", state: "OH", estimated_publishable_dogs: 70 }),
    org({ org_id: "al", state: "AL", estimated_publishable_dogs: 60 }),
    org({ org_id: "ga", state: "GA", estimated_publishable_dogs: 90 }),
  ]);
  const result = selectOrganizations(discovery, coverageReport(), {
    now: NOW, maxOrganizations: 3, maxCandidateDogs: 250, preferredStates: ["GA", "AL", "OH", "NC"],
  });
  assert.deepEqual(result.selected.map((row) => row.state), ["GA", "AL", "OH"]);
  assert.equal(result.selected_organization_count, 3);
  assert.equal(result.estimated_candidate_dogs, 220);
  assert.equal(result.target_state_policy.thin_inventory_states.includes("NC"), true);
});

test("known organizations remain excluded unless a single exact staged requalification scope allows them", () => {
  const existing = org({ org_id: "123", state: "GA", already_known: true });
  const other = org({ org_id: "456", state: "AL", already_known: true });
  const discovery = discoveryReport([existing, other]);
  assert.equal(selectOrganizations(discovery, coverageReport(), { now: NOW }).selected.length, 0);
  const result = selectOrganizations(discovery, coverageReport(), { now: NOW, maxOrganizations: 1, allowKnownOrgIds: ["123"] });
  assert.deepEqual(result.selected.map(row => row.org_id), ["123"]);
  assert.ok(result.rejected.find(row => row.org_id === "456").reasons.includes("already_known_source"));
});

test("strict source and candidate-dog limits are honored without partial organizations", () => {
  const discovery = discoveryReport([
    org({ org_id: "ga", state: "GA", estimated_publishable_dogs: 140 }),
    org({ org_id: "al", state: "AL", estimated_publishable_dogs: 130 }),
    org({ org_id: "oh", state: "OH", estimated_publishable_dogs: 80 }),
  ]);
  const result = selectOrganizations(discovery, coverageReport(), { now: NOW, maxOrganizations: 2, maxCandidateDogs: 200, preferredStates: ["GA", "AL", "OH"] });
  assert.equal(result.selected.length, 1);
  assert.equal(result.estimated_candidate_dogs, 140);
  assert.equal(result.limits.max_candidate_dogs, 200);
});

test("stale, failed, or incomplete reports cannot be converted to zero-coverage selection", () => {
  const discovery = discoveryReport([org({ org_id: "ga", state: "GA" })]);
  const stale = coverageReport({ generated_at: "2026-11-01T00:00:00.000Z" });
  assert.throws(() => selectOrganizations(discovery, stale, { now: NOW }), /stale or from the future/);
  assert.throws(() => selectOrganizations({ ...discovery, discovery: { status: "partial" } }, coverageReport(), { now: NOW }), /incomplete/);
  assert.throws(() => selectOrganizations(discovery, { generated_at: new Date(NOW).toISOString() }, { now: NOW }), /state_counts or geography/);
  assert.throws(() => selectOrganizations(discovery, {
    verification: { status: "unverified", reference_timestamp: new Date(NOW).toISOString() },
    nationwide_coverage: { state_inventory: [] },
  }, { now: NOW }), /unverified/);
});

test("duplicate organizations and animals are rejected from manual review", () => {
  const rows = [
    org({ org_id: "dup", state: "GA" }),
    org({ org_id: "dup", state: "GA" }),
    org({ org_id: "animal-dupe", state: "AL", duplicate_animal_count: 1 }),
    org({ org_id: "identity", state: "OH", identity_issue_count: 1 }),
  ];
  const result = selectOrganizations(discoveryReport(rows), coverageReport(), { now: NOW, maxOrganizations: 10 });
  assert.equal(result.selected.length, 0);
  assert.ok(result.rejected.every((row) => row.reasons.length > 0));
});

test("qualification enforces photo, adoption link, biography, readiness, identity and duplicate gates", () => {
  const complete = {
    state: "GA", dog_count: 10, photo_coverage_pct: 95, adoption_destination_coverage_pct: 95,
    description_coverage_pct: 60, publication_ready_pct: 80,
    organization_directory_location_coverage_pct: 100, animal_specific_link_coverage_pct: 80,
    pending_or_courtesy_pct: 0, identity_issue_count: 0, duplicate_animal_count: 0,
  };
  assert.equal(qualification(complete).qualification_status, "qualified_for_manual_review");
  const badBio = qualification({ ...complete, description_coverage_pct: 20 });
  assert.equal(badBio.qualified, false);
  assert.ok(badBio.rejection_reasons.includes("biography_coverage_below_50pct"));
  assert.ok(qualification({ ...complete, photo_coverage_pct: 89 }).rejection_reasons.includes("photo_coverage_below_90pct"));
  assert.ok(qualification({ ...complete, duplicate_animal_count: 1 }).rejection_reasons.includes("duplicate_animals"));
});

test("organization directory geography is kept separate from animal-level placement evidence", () => {
  const geo = sourceGeography(
    { attributes: { locationState: "NC" } },
    { attributes: { city: "Atlanta", state: "GA" } },
    { attributes: { city: "Raleigh", state: "NC" } },
  );
  assert.equal(geo.candidateState, "GA");
  assert.equal(geo.candidateBasis, "organization_directory");
  assert.equal(geo.organizationCity, "Atlanta");
  assert.equal(geo.explicitPlacementState, null);
  const explicit = sourceGeography({ attributes: { placementCity: "Foster City", placementState: "CA" } }, null, null);
  assert.equal(explicit.explicitPlacementCity, "Foster City");
  assert.equal(explicit.explicitPlacementState, "CA");
});

test("cost and processing estimates use but never increase the existing 100-dog daily cap", () => {
  const result = selectOrganizations(discoveryReport([org({ org_id: "ga", state: "GA", estimated_publishable_dogs: 205 })]), coverageReport(), { now: NOW, maxOrganizations: 1, maxCandidateDogs: 250 });
  assert.equal(result.enrichment_estimate.daily_cap, 100);
  assert.equal(result.enrichment_estimate.processing_days_at_existing_cap, 3);
  assert.equal(result.enrichment_estimate.estimated_cost_usd, 0.236775);
  assert.throws(() => selectOrganizations(discoveryReport([]), coverageReport(), { now: NOW, dailyEnrichmentCap: 101 }), /dailyEnrichmentCap/);
});

test("selection is explicitly non-activating and non-publishing, with no database writer", () => {
  const result = selectOrganizations(discoveryReport([org({ org_id: "ga", state: "GA" })]), coverageReport(), { now: NOW });
  assert.equal(result.selected[0].source_activation, "not_performed");
  assert.equal(result.selected[0].dog_publication, "not_performed");
  const source = fs.readFileSync(new URL("./select-rescuegroups-pilot.cjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /@supabase|\.insert\(|\.upsert\(|\.update\(|\.delete\(|enable-cohort|publication_eligible/);
});

test("selection output cannot be directed into the public repository", () => {
  assert.throws(() => assertPrivateOutput("reports/candidate-details.json", process.cwd()), /outside the public repository/);
  assert.ok(assertPrivateOutput("/tmp/selection-private.json", process.cwd()).startsWith("/tmp/"));
});

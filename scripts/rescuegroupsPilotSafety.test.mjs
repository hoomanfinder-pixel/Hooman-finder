import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { selectOrganizations, US_STATES } = require("./select-rescuegroups-pilot.cjs");
const dryRun = require("./dry-run-rescuegroups-pilot.cjs");
const manager = require("./manage-rescuegroups-pilot.cjs");

function fixtures(now = Date.now()) {
  const generated = new Date(now).toISOString();
  const coverage = {
    verification: { status: "verified", reference_timestamp: generated },
    nationwide_coverage: { state_inventory: US_STATES.map((state) => ({ state, public_dogs: state === "GA" ? 0 : 1 })) },
  };
  const discovery = {
    generated_at: generated,
    discovery: { status: "complete", requests: 1, retries: 0 },
    organizations: [{
      org_id: "synthetic-1001", name: "Synthetic Georgia Rescue", state: "GA", state_basis: "organization_directory",
      organization_city: "Atlanta", organization_url: "https://example.org/adopt", dog_count: 20,
      estimated_publishable_dogs: 20, photo_coverage_pct: 100, adoption_destination_coverage_pct: 100,
      animal_specific_link_coverage_pct: 100, description_coverage_pct: 100,
      organization_directory_location_coverage_pct: 100, explicit_animal_placement_fields_pct: 0,
      publication_ready_pct: 100, identity_issue_count: 0, duplicate_animal_count: 0,
      already_known: false, qualified: true, qualification_status: "qualified_for_manual_review",
      rejection_reasons: [], score: 98, source_reliability_status: "unverified_new_source",
    }],
  };
  const selection = selectOrganizations(discovery, coverage, { now, maxOrganizations: 1, maxCandidateDogs: 250 });
  const fingerprint = `${selection.generated_at}:${selection.selected.map((org) => String(org.org_id)).sort().join(",")}`;
  const qualification = {
    generated_at: generated,
    mode: "READ ONLY — NO SOURCE REGISTRATION, ACTIVATION, OR PUBLICATION",
    selection_generated_at: selection.generated_at,
    selection_fingerprint: fingerprint,
    summary: { potential_duplicates: 0, shelter_ambiguities_or_conflicts: 0, exact_expected_public_increase: 10 },
    organizations: [{ org_id: "synthetic-1001", name: "Synthetic Georgia Rescue", fetched: 20, accepted: 10 }],
  };
  return { now, coverage, discovery, selection, qualification };
}

function completeAuthorizationFixture(now, ids = ["synthetic-1001"]) {
  return {
    RG_RESCUEGROUPS_AUTHORIZATION_STATUS: "verified",
    RG_RESCUEGROUPS_AUTHORIZATION_ID: "TEST-ONLY-NOT-REAL-AUTHORIZATION",
    RG_RESCUEGROUPS_AUTHORIZATION_ISSUED_AT: new Date(now - 60_000).toISOString(),
    RG_RESCUEGROUPS_AUTHORIZATION_EXPIRES_AT: new Date(now + 60 * 60_000).toISOString(),
    RG_RESCUEGROUPS_AUTHORIZED_ACTIONS: "dry-run,source-management",
    RG_RESCUEGROUPS_AUTHORIZED_ORG_IDS: ids.join(","),
  };
}

test("valid bounded synthetic selection passes the report checks without external approval", () => {
  const { selection, now } = fixtures();
  const result = dryRun.validateSelection(selection, { now });
  assert.deepEqual(result.organizationIds, ["synthetic-1001"]);
  assert.equal(result.candidateDogs, 20);
});

test("historical, malformed, unqualified, stale, and over-limit selection reports fail closed", () => {
  const { selection, now } = fixtures();
  const historical = { generated_at: "2026-09-19T15:55:07.006Z", selected: [{ org_id: "old" }] };
  assert.throws(() => dryRun.validateSelection(historical, { now }), /invalid_selection_report|selection_not_manual_review_report/);
  assert.throws(() => dryRun.validateSelection({ ...selection, generated_at: "2026-09-01T00:00:00Z" }, { now }), /selection_expired/);
  assert.throws(() => dryRun.validateSelection({ ...selection, coverage_verification: { status: "unverified" } }, { now }), /coverage_evidence_unverified/);
  assert.throws(() => dryRun.validateSelection({ ...selection, selected: [{ ...selection.selected[0], manual_review_eligible: false }] }, { now }), /source_not_qualified/);
  const tooMany = structuredClone(selection);
  tooMany.selected[0].estimated_publishable_dogs = 251;
  tooMany.estimated_candidate_dogs = 251;
  tooMany.expected_qualified_dogs = 251;
  assert.throws(() => dryRun.validateSelection(tooMany, { now }), /candidate_dog_limit_exceeded/);
});

test("expired, missing, unverified, and out-of-scope RescueGroups authorization is rejected", () => {
  const now = Date.now();
  const ids = ["synthetic-1001"];
  assert.throws(() => dryRun.verifyRescueGroupsAuthorization({}, ids, now), /missing_expired_or_unverified/);
  const validForTestsOnly = completeAuthorizationFixture(now);
  assert.throws(() => dryRun.verifyRescueGroupsAuthorization({ ...validForTestsOnly, RG_RESCUEGROUPS_AUTHORIZATION_STATUS: "pending" }, ids, now), /missing_expired_or_unverified/);
  assert.throws(() => dryRun.verifyRescueGroupsAuthorization({ ...validForTestsOnly, RG_RESCUEGROUPS_AUTHORIZATION_EXPIRES_AT: new Date(now - 1).toISOString() }, ids, now), /missing_expired_or_unverified/);
  assert.throws(() => dryRun.verifyRescueGroupsAuthorization({ ...validForTestsOnly, RG_RESCUEGROUPS_AUTHORIZED_ORG_IDS: "other" }, ids, now), /scope_mismatch/);
});

test("unauthorized dry-run stops before Supabase client creation or RescueGroups requests", async () => {
  const { selection, now } = fixtures();
  let clientCalls = 0;
  let apiCalls = 0;
  await assert.rejects(dryRun.runDryRun({
    selection,
    now,
    env: { RESCUEGROUPS_API_KEY: "synthetic-only", VITE_SUPABASE_URL: "https://invalid.example", SUPABASE_SERVICE_ROLE_KEY: "synthetic-only" },
    createDbClient: () => { clientCalls += 1; throw new Error("must not construct client"); },
    fetchRoster: async () => { apiCalls += 1; throw new Error("must not call API"); },
  }), /rescuegroups_authorization_missing_expired_or_unverified/);
  assert.equal(clientCalls, 0);
  assert.equal(apiCalls, 0);
});

test("authorization-gated dry-run cannot write a report inside the public repository", () => {
  assert.throws(() => dryRun.assertPrivateOutput("reports/private-candidate.json", process.cwd()), /outside_public_repository/);
  assert.ok(dryRun.assertPrivateOutput(path.join(os.tmpdir(), "candidate-private.json"), process.cwd()).startsWith(os.tmpdir()));
});

test("dry-run aggregate omits individual dog identifiers and raw dog content", () => {
  const { selection, now } = fixtures();
  const report = dryRun.buildReport(selection, [{
    organization: selection.selected[0],
    dogs: [{ rescuegroups_id: "SYNTHETIC-ANIMAL-ID", external_id: "SYNTHETIC-ANIMAL-ID", adoption_url: "https://example.org/dog", photo_url: "https://example.org/photo.jpg", adoptable: true }],
  }], [], [], new Date(now));
  const serialized = JSON.stringify(report);
  assert.match(serialized, /Synthetic Georgia Rescue/);
  assert.doesNotMatch(serialized, /SYNTHETIC-ANIMAL-ID|source biography|description/);
  assert.equal(report.summary.potential_duplicates, 0);
});

test("historical selections cannot authorize registration or activation before database access", async () => {
  const { now, qualification } = fixtures();
  let clientCalls = 0;
  const historical = { generated_at: "2026-09-19T00:00:00Z", selected: [{ org_id: "old" }] };
  await assert.rejects(manager.runManager({
    args: { mode: "register-disabled" },
    selection: historical,
    qualificationReport: qualification,
    now,
    env: { VITE_SUPABASE_URL: "https://invalid.example", SUPABASE_SERVICE_ROLE_KEY: "synthetic-only" },
    createDbClient: () => { clientCalls += 1; throw new Error("must not construct client"); },
  }));
  assert.equal(clientCalls, 0);
});

test("a qualification report alone cannot authorize source registration", async () => {
  const { selection, qualification, now } = fixtures();
  let clientCalls = 0;
  const env = { VITE_SUPABASE_URL: "https://invalid.example", SUPABASE_SERVICE_ROLE_KEY: "synthetic-only" };
  await assert.rejects(manager.runManager({
    args: { mode: "register-disabled", confirmation: "REGISTER-DISABLED" },
    selection, qualificationReport: qualification, now, env,
    createDbClient: () => { clientCalls += 1; throw new Error("must not construct client"); },
  }), /rescuegroups_authorization_missing_expired_or_unverified/);
  assert.equal(clientCalls, 0);
});

test("valid qualification and data-use evidence still need separate source-change approval", () => {
  const { selection, qualification, now } = fixtures();
  const env = completeAuthorizationFixture(now);
  assert.throws(() => manager.validateOperation({
    args: { mode: "register-disabled", confirmation: "REGISTER-DISABLED" },
    selection, qualificationReport: qualification, env, now,
  }), /source_change_authorization_missing_expired_or_unverified/);
});

test("expired or unverified source-change approval fails closed", () => {
  const now = Date.now();
  const ids = ["synthetic-1001"];
  assert.throws(() => manager.verifySourceChangeAuthorization({}, ids, "register-disabled", now), /missing_expired_or_unverified/);
  const testOnlyApproval = {
    RG_SOURCE_CHANGE_AUTHORIZATION_STATUS: "verified",
    RG_SOURCE_CHANGE_AUTHORIZATION_ID: "TEST-ONLY-NOT-REAL-APPROVAL",
    RG_SOURCE_CHANGE_AUTHORIZATION_ISSUED_AT: new Date(now - 1000).toISOString(),
    RG_SOURCE_CHANGE_AUTHORIZATION_EXPIRES_AT: new Date(now + 60_000).toISOString(),
    RG_SOURCE_CHANGE_AUTHORIZED_ACTIONS: "register-disabled",
    RG_SOURCE_CHANGE_AUTHORIZED_ORG_IDS: ids.join(","),
  };
  assert.throws(() => manager.verifySourceChangeAuthorization({ ...testOnlyApproval, RG_SOURCE_CHANGE_AUTHORIZATION_STATUS: "unverified" }, ids, "register-disabled", now), /missing_expired_or_unverified/);
  assert.throws(() => manager.verifySourceChangeAuthorization({ ...testOnlyApproval, RG_SOURCE_CHANGE_AUTHORIZATION_EXPIRES_AT: new Date(now - 1).toISOString() }, ids, "register-disabled", now), /missing_expired_or_unverified/);
});

test("source-disable quarantine remains available only with explicit bounded org scope", () => {
  assert.throws(() => manager.parseArguments(["node", "manage", "disable-cohort", "--org-ids=1001"]), /emergency_quarantine_confirmation_required/);
  const args = manager.parseArguments(["node", "manage", "disable-cohort", "--org-ids=1001,1002", "--emergency-quarantine=YES-I-MEAN-DISABLE"]);
  const plan = manager.validateOperation({ args, env: {}, now: Date.now() });
  assert.equal(plan.emergency, true);
  assert.deepEqual(plan.organizationIds, ["1001", "1002"]);
});

test("emergency quarantine uses the existing restrictive disable update in a mock database", async () => {
  const rows = [{ id: "source-row-1", external_org_id: "1001", enabled: true, publication_eligible: true, last_sync_status: "success" }];
  const updates = [];
  const fakeClient = {
    from() {
      return {
        select() {
          const query = {
            eq() { return query; },
            in(_field, values) { return Promise.resolve({ data: rows.filter((row) => values.includes(row.external_org_id)), error: null }); },
          };
          return query;
        },
        update(patch) {
          return {
            eq(_field, value) {
              const row = rows.find((item) => item.id === value);
              if (row) Object.assign(row, patch);
              updates.push(patch);
              return Promise.resolve({ error: null });
            },
          };
        },
      };
    },
  };
  const args = manager.parseArguments(["node", "manage", "disable-cohort", "--org-ids=1001", "--emergency-quarantine=YES-I-MEAN-DISABLE"]);
  const result = await manager.runManager({
    args,
    selection: null,
    env: { VITE_SUPABASE_URL: "https://synthetic.invalid", SUPABASE_SERVICE_ROLE_KEY: "synthetic-only" },
    createDbClient: () => fakeClient,
  });
  assert.equal(result.enabled, 0);
  assert.equal(result.publication_eligible, 0);
  assert.equal(rows[0].enabled, false);
  assert.equal(rows[0].publication_eligible, false);
  assert.equal(updates.length, 1);
});

test("importing downstream scripts does not issue network requests", () => {
  let calls = 0;
  const originalFetch = global.fetch;
  global.fetch = async () => { calls += 1; throw new Error("unexpected network request"); };
  try {
    for (const filename of ["./dry-run-rescuegroups-pilot.cjs", "./manage-rescuegroups-pilot.cjs"]) {
      const resolved = require.resolve(filename);
      delete require.cache[resolved];
      require(filename);
    }
  } finally {
    global.fetch = originalFetch;
  }
  assert.equal(calls, 0);
});

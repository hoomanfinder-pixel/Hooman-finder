import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { selectOrganizations, US_STATES } = require("./select-rescuegroups-pilot.cjs");
const dryRun = require("./dry-run-rescuegroups-pilot.cjs");
const { impactEvidence } = require("./expansionThresholds.cjs");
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
    organizations: [{ org_id: "synthetic-1001", name: "Synthetic Georgia Rescue", state: "GA", fetched: 20, accepted: 10 }],
  };
  return { now, coverage, discovery, selection, qualification };
}

function completeAuthorizationFixture(now, ids = ["synthetic-1001"]) {
  return {
    RG_RESCUEGROUPS_AUTHORIZATION_STATUS: "verified",
    RG_RESCUEGROUPS_AUTHORIZATION_ID: "TEST-ONLY-NOT-REAL-AUTHORIZATION",
    RG_RESCUEGROUPS_AUTHORIZATION_ISSUED_AT: new Date(now - 60_000).toISOString(),
    RG_RESCUEGROUPS_AUTHORIZATION_REVALIDATED_AT: new Date(now - 60_000).toISOString(),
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
  assert.throws(() => dryRun.verifyRescueGroupsAuthorization({ ...validForTestsOnly,
    RG_RESCUEGROUPS_PROVIDER_EXPIRES_AT: new Date(now - 1).toISOString() }, ids, now), /missing_expired_or_unverified/);
  assert.throws(() => dryRun.verifyRescueGroupsAuthorization({ ...validForTestsOnly,
    RG_RESCUEGROUPS_AUTHORIZATION_REVALIDATED_AT: new Date(now - 31 * 86400000).toISOString() }, ids, now), /missing_expired_or_unverified/);
  assert.throws(() => dryRun.verifyRescueGroupsAuthorization({ ...validForTestsOnly, RG_RESCUEGROUPS_AUTHORIZED_ORG_IDS: "other" }, ids, now), /scope_mismatch/);
});

test("standing provider registration has no invented expiry while explicit expiry, revalidation and revocation fail closed", () => {
  const now = Date.now();
  const base = completeAuthorizationFixture(now);
  const standing = { ...base };
  assert.equal(dryRun.verifyRescueGroupsAuthorization(standing, ["synthetic-1001"], now).providerExpiresAt, null);
  const longStanding = { ...standing, RG_RESCUEGROUPS_AUTHORIZATION_ISSUED_AT: new Date(now - 365 * 86400000).toISOString(),
    RG_RESCUEGROUPS_AUTHORIZATION_REVALIDATED_AT: new Date(now - 1000).toISOString() };
  assert.equal(dryRun.verifyRescueGroupsAuthorization(longStanding, ["synthetic-1001"], now).providerExpiresAt, null);
  assert.throws(() => dryRun.verifyRescueGroupsAuthorization({ ...longStanding,
    RG_RESCUEGROUPS_AUTHORIZATION_REVALIDATED_AT: new Date(now - 31 * 86400000).toISOString() },
    ["synthetic-1001"], now), /missing_expired_or_unverified/);
  assert.throws(() => dryRun.verifyRescueGroupsAuthorization({ ...standing,
    RG_RESCUEGROUPS_PROVIDER_EXPIRES_AT: new Date(now + 1000).toISOString() }, ["synthetic-1001"], now + 1001),
    /missing_expired_or_unverified/);
  assert.throws(() => dryRun.verifyRescueGroupsAuthorization({ ...standing,
    RG_RESCUEGROUPS_AUTHORIZATION_STATUS: "revoked" }, ["synthetic-1001"], now), /missing_expired_or_unverified/);
  assert.throws(() => dryRun.verifyRescueGroupsAuthorization({ ...standing,
    RG_RESCUEGROUPS_AUTHORIZATION_REVALIDATED_AT: new Date(now - 31 * 86400000).toISOString() },
    ["synthetic-1001"], now), /missing_expired_or_unverified/);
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

const { PILOT_MARKER } = require("./rescuegroups-pilot-policy.cjs");
const { syncConfiguredRescues, mergeManagedRescues, applyPublicationFilterToExistingUpdate } = require("../sync-rescuegroups-dogs.cjs");
function grantFixture(now, org) {
  return JSON.stringify({
    terms: "2026-11-24", reviewed: true,
    authorization: { ...completeAuthorizationFixture(now, [org]), RG_RESCUEGROUPS_AUTHORIZED_ACTIONS: "publication" },
    organizations: { [org]: { display: true, probe: true, images: true, placement: "GA", evidence: "fixture",
      eligibility: { status:"verified", org_id:org, checked_at:new Date(now-1000).toISOString(),
        expires_at:new Date(now+24*60*60_000).toISOString(), evidence:"synthetic current org sharing response" },
      website: "https://fixture.example", adoptionOrigins:["https://adopt.example"], imageOrigins:["https://cdn.example"] } },
  });
}

function pilotFixture(checkReadiness = async () => ({inventory_ready:true,public_dogs:888})) {
  const { selection, qualification, now } = fixtures();
  const id = selection.selected[0].org_id;
  const org = selection.selected[0];
  const stamp = offset => new Date(now - offset).toISOString();
  Object.assign(org, { dog_count: 40, estimated_publishable_dogs: 40, organization_url: "https://fixture.example" });
  Object.assign(selection, { generated_at: stamp(13*3600000), source_report_generated_at: stamp(13*3600000),
    coverage_report_generated_at: stamp(13*3600000), estimated_candidate_dogs: 40, expected_qualified_dogs: 40 });
  qualification.selection_generated_at = selection.generated_at;
  qualification.selection_fingerprint = selection.generated_at + ":" + id;
  Object.assign(qualification.organizations[0], { fetched:39, accepted:28 });
  qualification.summary.exact_expected_public_increase=28;
  const row = { id:"source", external_org_id:id, display_name:selection.selected[0].name, source_type:"rescuegroups",
    shelter_id:"shelter", enabled:false, publication_eligible:false, last_sync_attempt_at:null, last_successful_sync_at:null,
    last_sync_status:"disabled", disabled_reason:"Controlled multistate pilot: registered pending separately approved activation" };
  const run = { ingestion_source_id:row.id, started_at:new Date(now-5000).toISOString(), finished_at:new Date(now-1000).toISOString(),
    status:"success", inserted_count:0, updated_count:0, failed_count:0, filtered_count:40, stale_marked_count:0, fetched_count:40 };
  const env = { ...completeAuthorizationFixture(now), VITE_SUPABASE_URL:"https://invalid.example", SUPABASE_SERVICE_ROLE_KEY:"fixture",
    RG_SOURCE_CHANGE_AUTHORIZATION_STATUS:"verified", RG_SOURCE_CHANGE_AUTHORIZATION_ID:"fixture",
    RG_SOURCE_CHANGE_AUTHORIZATION_ISSUED_AT:new Date(now-10000).toISOString(),
    RG_SOURCE_CHANGE_AUTHORIZATION_EXPIRES_AT:new Date(now+10000).toISOString(),
    RG_SOURCE_CHANGE_AUTHORIZED_ACTIONS:"stage-cohort,enable-cohort", RG_SOURCE_CHANGE_AUTHORIZED_ORG_IDS:id,
    RESCUEGROUPS_API_KEY:"test-provider", RG_PILOT_PUBLIC_POLICY:grantFixture(now,id) };
  const first={...run,started_at:stamp(12*3600000+20000),finished_at:stamp(12*3600000+10000)};
  const observationWindows=[];
  qualification.reconciliation = { baseline:888, previous:40, current:39, retained:39, minimum_minutes:720,
    ...impactEvidence(39, 39, 28, false, {suitable:69,strong:27,underserved:22}, "standard"),
    source:row.id, shelter:row.shelter_id, started:now-500, expires:now+5000, runs:[{...run},first] };
  qualification.pilot_signature = require("./pilot-observations.cjs").signReport(env.RESCUEGROUPS_API_KEY,
    selection, qualification, JSON.parse(env.RG_PILOT_PUBLIC_POLICY).organizations[id]);
  let race = false;
  const client = { from(table) {
    if(table==="shelters") return {select(){return this;},eq(){return this;},single(){return {data:{
      rescuegroups_org_id:id,name:org.name,city:org.organization_city,state:org.state,website:org.organization_url
    }};}};
    assert.ok(["ingestion_sources","ingestion_runs"].includes(table));
    const target = table === "ingestion_sources" ? row : run;
    let update;
    const match = {};
    return {
      select(){return this;}, eq(key,value){match[key]=value;return this;}, is(key,value){return this.eq(key,value);},
      order(){return this;},limit(n){assert.equal(n,2);return {data:[run, first]};},
      in(key,values){return {data:values.includes(target[key])?[{...target}]:[]};},
      update(patch){update=patch;if(race) Object.assign(row,{ enabled:false, disabled_reason:"quarantined" });return this;},
      single(){
        if (!Object.entries(match).every(([k,v]) => target[k] === v)) return {error:true};
        if (update) Object.assign(target,update);
        return {data:{...target}};
      },
    };
  }, rpc(name,args){
    observationWindows.push({name,args});
    Object.assign(row,{enabled:true,publication_eligible:false,last_sync_status:"never",
      disabled_reason:"Controlled multistate pilot: observing rosters without dog writes"});
    return {data:"11111111-1111-4111-8111-111111111111",error:null};
  }};
  // Staging precedes both observations. Only promotion receives reconciliation evidence.
  const stageSelection = structuredClone(selection);
  for (const key of ["generated_at","source_report_generated_at","coverage_report_generated_at"])
    stageSelection[key] = stamp(5*60000);
  const advance = mode => {
    const staging = mode === "stage-cohort" && qualification.reconciliation;
    return manager.runManager({ selection:staging ? stageSelection : selection,
      qualificationReport:staging ? { ...qualification, reconciliation:undefined, pilot_signature:undefined,
        selection_generated_at:stageSelection.generated_at, selection_fingerprint:stageSelection.generated_at+":"+id } : qualification,
      now, env, checkReadiness, createDbClient:()=>client,
    args:manager.parseArguments(["node","manage",mode,"--org-ids="+id,"--confirm-production-change="+(mode==="stage-cohort"?"STAGE":"ENABLE")]) }); };
  return { row, run, qualification, env, client, stageSelection, stage:()=>advance("stage-cohort"), enable:()=>advance("enable-cohort"),
    now, selection, first, observationWindows, race:()=>{race=true;}, finish:()=>Object.assign(row,{last_sync_status:"success",last_sync_attempt_at:run.started_at,last_successful_sync_at:run.finished_at}) };
}

test("a failed production readiness check leaves the pilot private", async () => {
  for (const outcome of [null, {}, {inventory_ready:false}, {inventory_ready:true,public_dogs:889}]) {
    const f = pilotFixture(async () => outcome);
    await f.stage();
    f.finish();
    await assert.rejects(f.enable(), /expansion_not_ready/);
    assert.equal(f.row.publication_eligible,false);
  }
});

test("organization sharing eligibility independently expires, revokes and binds to one organization", () => {
  const now=Date.now(), raw=grantFixture(now,"1001"), base=JSON.parse(raw);
  assert.equal(require("./rescuegroups-pilot-policy.cjs").pilotGrant(raw,"1001","GA",now).eligibility.org_id,"1001");
  const mutate=(fn)=>{const p=structuredClone(base);fn(p.organizations["1001"].eligibility,p);return JSON.stringify(p);};
  for(const invalid of [
    (elig,p)=>{delete p.organizations["1001"].eligibility;},
    p=>{p.status="revoked";},
    p=>{p.expires_at=new Date(now-1).toISOString();},
    p=>{p.org_id="1002";},
    p=>{p.checked_at=new Date(now+1000).toISOString();},
    p=>{p.evidence="";},
  ]) assert.throws(()=>require("./rescuegroups-pilot-policy.cjs").pilotGrant(mutate(invalid),"1001","GA",now),
    /organization_eligibility_missing_expired_or_unverified/);
});

test("disabled registration must first be staged and observed, then separately approved with publication rights", async () => {
  const f = pilotFixture();
  await assert.rejects(f.enable(), /unexpected_pilot_state/);
  assert.equal((await f.stage()).publication_eligible,0);
  assert.equal(f.row.enabled,true);
  await assert.rejects(f.stage(), /unexpected_pilot_state/);
  await assert.rejects(f.enable(), /unexpected_pilot_state/);
  f.finish();
  f.env.RG_SOURCE_CHANGE_AUTHORIZED_ACTIONS="stage-cohort";
  await assert.rejects(f.enable(), /scope_mismatch/);
  f.env.RG_SOURCE_CHANGE_AUTHORIZED_ACTIONS="enable-cohort";
  const policy = f.env.RG_PILOT_PUBLIC_POLICY;
  delete f.env.RG_PILOT_PUBLIC_POLICY;
  await assert.rejects(f.enable(), /pilot_policy_required/);
  f.env.RG_PILOT_PUBLIC_POLICY=policy;
  assert.equal((await f.enable()).publication_eligible,1);
  assert.equal(f.row.disabled_reason,PILOT_MARKER);
  await assert.rejects(f.enable(), /unexpected_pilot_state/);
});

test("a fresh manager staging action atomically stores an expiring private observation window", async () => {
  const f=pilotFixture();
  const selectedAt=f.now-5*60000;
  for(const key of ["generated_at","source_report_generated_at","coverage_report_generated_at"])
    f.selection[key]=new Date(selectedAt).toISOString();
  f.qualification.selection_generated_at=f.selection.generated_at;
  f.qualification.selection_fingerprint=f.selection.generated_at+":"+f.selection.selected[0].org_id;
  delete f.qualification.reconciliation;
  delete f.qualification.pilot_signature;
  await f.stage();
  assert.equal(f.row.enabled,true);
  assert.equal(f.row.publication_eligible,false);
  assert.equal(f.observationWindows.length,1);
  assert.equal(f.observationWindows[0].name,"stage_private_expansion_observation_window");
  assert.equal(f.observationWindows[0].args.p_external_org_id,"synthetic-1001");
  assert.equal(f.observationWindows[0].args.p_selected_dog_count,40);
  assert.equal(Date.parse(f.observationWindows[0].args.p_expires_at),selectedAt+24*60*60*1000);
});

test("the impact-based small-source pathway still requires the state to remain uncovered at promotion", async () => {
  const checkReadiness = async () => ({ inventory_ready:true, public_dogs:888, public_dogs_by_state:{ GA:0 }, unresolved_public_placements:0 });
  const f = pilotFixture(checkReadiness);
  const org = f.selection.selected[0], evidence = f.qualification.organizations[0];
  org.dog_count=18; org.estimated_publishable_dogs=15; f.selection.estimated_candidate_dogs=15; f.selection.expected_qualified_dogs=15;
  evidence.fetched=18; evidence.accepted=8; f.qualification.summary.exact_expected_public_increase=8;
  f.run.fetched_count=18; f.run.filtered_count=18; f.first.fetched_count=18; f.first.filtered_count=18;
  f.qualification.reconciliation={ baseline:888, previous:18, current:18, retained:18, minimum_minutes:720,
    ...impactEvidence(18, 15, 8, true, {suitable:72,strong:28,underserved:28}, "small_uncovered_state"),
    source:f.qualification.reconciliation.source, shelter:f.qualification.reconciliation.shelter,
    started:Date.now()-500, expires:Date.now()+5000, runs:[{...f.run},{...f.first}] };
  f.qualification.pilot_signature=require("./pilot-observations.cjs").signReport(f.env.RESCUEGROUPS_API_KEY,
    f.selection,f.qualification,JSON.parse(f.env.RG_PILOT_PUBLIC_POLICY).organizations[org.org_id]);
  await f.stage(); f.finish();
  assert.equal((await f.enable()).publication_eligible,1);

  const covered=pilotFixture(async()=>({ inventory_ready:true, public_dogs:888, public_dogs_by_state:{ GA:1 }, unresolved_public_placements:0 }));
  Object.assign(covered.qualification.reconciliation,{ fetched:18,candidateable:15,verified:8,state_uncovered:true,
    scenario_count:128,gains:{suitable:72,strong:28,underserved:28},pathway:"small_uncovered_state" });
  covered.qualification.pilot_signature=require("./pilot-observations.cjs").signReport(covered.env.RESCUEGROUPS_API_KEY,
    covered.selection,covered.qualification,JSON.parse(covered.env.RG_PILOT_PUBLIC_POLICY).organizations[covered.selection.selected[0].org_id]);
  await covered.stage(); covered.finish();
  await assert.rejects(covered.enable(),/small_source_state_coverage_changed/);
  assert.equal(covered.row.publication_eligible,false);
});

test("staging rejects ambiguous scope, stale evidence, changed totals, failed runs, writes and a concurrent quarantine", async () => {
  assert.throws(()=>manager.parseArguments(["node","manage","stage-cohort","--cohort=A","--org-ids=1"]), /explicit_scope/);
  for (const change of [
    f=>{delete f.qualification.pilot_signature;}, f=>{f.qualification.reconciliation.suitable=100;}, f=>{f.run.fetched_count=19;}, f=>{f.run.failed_count=1;}, f=>{f.run.status="partial";},
    f=>{f.run.updated_count=1;}, f=>{f.run.stale_marked_count=1;}, f=>{f.run.filtered_count=19;},
    f=>{f.row.last_successful_sync_at="2000-01-01";}, f=>{f.qualification.organizations[0].state="FL";},
    f=>{f.qualification.organizations[0].accepted=null;}, f=>{f.qualification.summary.potential_duplicates=null;},
    f=>f.race(),
  ]) {
    const f=pilotFixture();
    await f.stage(); f.finish(); change(f);
    await assert.rejects(f.enable(),/staging|qualification|eligible_roster|pilot_transition|observation_evidence_mismatch|latest_attempt_mismatch/);
    assert.equal(f.row.publication_eligible,false);
  }
});

function syncFixture(publish=false) {
  const org="1001";
  const row={ id:"src", external_org_id:org, display_name:"Fixture", enabled:true, source_type:"rescuegroups",
    publication_eligible:publish, shelter_id:"shelter", disabled_reason:publish?PILOT_MARKER:"Controlled multistate pilot: observing rosters without dog writes" };
  row.private_observation_window={id:"window",source_id:row.id,external_org_id:org,shelter_id:"shelter",
    status:"active",selection_generated_at:new Date(Date.now()-1000).toISOString(),
    expires_at:new Date(Date.now()+86400000).toISOString(),selected_dog_count:2,authorization_fingerprint:""};
  const rescues=mergeManagedRescues([], [row], [{id:"shelter",state:"GA"}]);
  const dogs=["101","102"].map(id=>({rescuegroups_id:id, external_id:id, rescuegroups_org_id:org, name:"Scout",
    shelter_name:"Fixture", shelter_website:"https://fixture.example", description:"Active", _sourceLocationStatus:"resolved",
    placement_state:"GA", source_location_state:"GA", photo_url:"https://cdn.example/"+id, adoption_url:"https://adopt.example/"+id }));
  const roster={ complete:true, staleMarkingAllowed:true, count:2, authoritativeIds:new Set(["101","102"]) };
  const calls=[];
  const summary=[];
  const png=Buffer.from("89504e470d0a1a0a0000000d494844520000008000000080","hex");
  const options={rescues, logger:{log(){},error(){}}, onRunStart:async()=>"run", onRunFinish:async(_,id,r)=>summary.push(r),
    fetchDogs:async()=>({roster,dogs}), attachShelters:()=>calls.push("attach"), markUnavailable:()=>calls.push("stale"),
    upsert:async rows=>{calls.push(rows);return {inserted:rows.filter(d=>!d._publicationFilterReason).length,updated:0};},
    readIdentities:async()=>[], pilotPolicy:grantFixture(Date.now(),org),
    providerApiKey:"synthetic-provider-key",
    pilotGet:async url=>({body:url.includes("cdn.")?png:Buffer.from("Adopt Scout "+url.split("/").pop()),
      response:{headers:new Headers({"content-type":url.includes("cdn.")?"image/png":"text/html"})}}) };
  return { options, roster, dogs, calls, summary };
}

async function authorizedPrivateSyncFixture() {
  const f=syncFixture();
  const {authorizationFingerprint}=await import("./privateObservationScheduler.mjs");
  f.options.rescues[0].privateObservationWindow.authorization_fingerprint=
    authorizationFingerprint(JSON.parse(f.options.pilotPolicy),"1001","GA");
  return f;
}

test("private sync records only aggregates and cannot touch a shelter, dog or missing ID", async () => {
  const f=await authorizedPrivateSyncFixture();
  const result=await syncConfiguredRescues(f.options);
  assert.equal(result.totalUpserted,0);
  assert.equal(result.sourceOutcomes[0].fetched_count,2);
  assert.equal(f.summary[0].upsertResult.filtered,2);
  assert.equal(f.summary[0].staleResult.skipped,true);
  assert.match(f.summary[0].roster.rosterFingerprint,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(result),/Scout|adopt.example/);
  assert.deepEqual(f.calls,[]);
  for (const mutate of [x=>{x.roster.complete=false;},x=>{x.roster.count=0;},x=>{x.dogs.pop();},
    x=>{x.dogs[0].rescuegroups_org_id="other";},x=>{x.options.fetchDogs=async()=>x.dogs;}]) {
    const bad=await authorizedPrivateSyncFixture(); mutate(bad);
    await assert.rejects(syncConfiguredRescues(bad.options),/refresh failed/);
    assert.deepEqual(bad.calls,[]);
    assert.ok(bad.summary[0].error);
  }
});

test("each approved sync verifies the current dog, placement and destination and withholds unverified rows", async () => {
  for (const mutate of [
    f=>{f.dogs[1].source_location_state="SC";},f=>{f.dogs[1].adoption_url="https://elsewhere.example/102";},
    f=>{f.dogs[1]._publicationFilterReason="pending";}, f=>{f.options.readIdentities=async()=>[{photo_url:f.dogs[1].photo_url}];},
    f=>{const get=f.options.pilotGet;f.options.pilotGet=url=>{if(url.endsWith("102"))throw Error("probe_budget");return get(url);};},
  ]) {
    const f=syncFixture(true);mutate(f);
    const result=await syncConfiguredRescues(f.options);
    assert.equal(result.totalUpserted,1);
    assert.equal(f.calls[1],"stale");
    assert.ok(f.calls[0][1]._publicationFilterReason);
    assert.equal(applyPublicationFilterToExistingUpdate({adoptable:true},f.calls[0][1]._publicationFilterReason).adoptable,false);
  }
});

test("missing or expired permissions and foreign source identities stop writes and reconciliation", async () => {
  for (const mutate of [f=>{f.options.pilotPolicy="";},f=>{const now=Date.now();f.options.pilotPolicy=grantFixture(now,"1001").replace("\"RG_RESCUEGROUPS_AUTHORIZED_ACTIONS\":", "\"RG_RESCUEGROUPS_PROVIDER_EXPIRES_AT\":\""+new Date(now-1).toISOString()+"\",\"RG_RESCUEGROUPS_AUTHORIZED_ACTIONS\":");},
    f=>{f.options.pilotPolicy=grantFixture(Date.now(),"1002");},
    f=>{f.options.readIdentities=async()=>[{rescuegroups_id:"101",ingestion_source_id:"other"}];}]) {
    const f=syncFixture(true);mutate(f);
    await assert.rejects(syncConfiguredRescues(f.options),/refresh failed/);
    assert.deepEqual(f.calls,[]);
  }
});

test("private observation fails before provider transport when organization eligibility is missing or expired", async () => {
  for (const policy of ["", (()=>{const p=JSON.parse(grantFixture(Date.now(),"1001"));delete p.organizations["1001"].eligibility;return JSON.stringify(p);})()]) {
    const f=await authorizedPrivateSyncFixture(); f.options.pilotPolicy=policy;
    f.options.fetchDogs=async()=>{throw Error("provider_transport_must_not_start");};
    await assert.rejects(syncConfiguredRescues(f.options),/refresh failed/);
    assert.deepEqual(f.calls,[]);
    assert.equal(f.summary.length,0);
  }
});

test("pilot location data is state-only and an all-withheld refresh remains partial", async () => {
  const { buildRequestBody } = require("../sync-rescuegroups-dogs.cjs");
  const f=syncFixture(true);
  assert.deepEqual(buildRequestBody(f.options.rescues[0]).data.fields.locations,["state"]);
  for (const dog of f.dogs) Object.assign(dog, {source_location_id:"restricted",source_location_latitude:42,source_location_city:"restricted"});
  f.options.pilotGet=async()=>{throw Error("probe_budget");};
  const result=await syncConfiguredRescues(f.options);
  assert.equal(result.totalUpserted,0);
  assert.equal(result.sourceOutcomes[0].status,"partial");
  assert.equal(result.sourceOutcomes[0].error_category,"unverified_pilot_listings");
  assert.equal(f.calls[0][0].source_location_state,"GA");
  assert.equal(f.calls[0][0].source_location_latitude,undefined);
  assert.doesNotMatch(JSON.stringify(f.calls),/restricted/);
});

test("a private plan refuses a promotion, swapped window, stale attempt, or unrelated org before provider I/O",async()=>{
  const {bindObservationPlan}=require("../sync-rescuegroups-dogs.cjs");
  const {options}=await authorizedPrivateSyncFixture();
  const rescue=options.rescues[0];
  rescue.privateObservationWindow.attempts=0;
  const plan=JSON.stringify([{id:"window",org:"1001",attempts:0}]);
  bindObservationPlan([rescue],plan,"1001");
  for (const change of [
    r=>{r.publicationEligible=true;},r=>{r.ingestionSourceState.publication_eligible=true;},
    r=>{r.privateObservationWindow.id="other";},r=>{r.privateObservationWindow.attempts=1;},
    r=>{r.rescueGroupsOrgId="1234";},r=>{r.disabledReason="";},
  ]) {
    const changed=structuredClone(rescue); change(changed);
    assert.throws(()=>bindObservationPlan([changed],plan,"1001"),/plan_changed/);
  }
});

test("ordinary daily sync cannot claim a new private source without a window",async()=>{
  const {existingDailyObservation}=require("../sync-rescuegroups-dogs.cjs");
  const {options,calls}=await authorizedPrivateSyncFixture();
  const rescue=options.rescues[0];
  rescue.privateObservationWindow=null;
  rescue.ingestionSourceState.no_window_history=true;
  const daily={GITHUB_WORKFLOW:"Sync RescueGroups Dogs",GITHUB_REF:"refs/heads/main",GITHUB_REPOSITORY_ID:"1120202596"};
  assert.equal(existingDailyObservation(rescue,daily),false);
  options.fetchDogs=()=>assert.fail("unclaimed roster request");
  const result=await syncConfiguredRescues(options);
  assert.equal(result.sourceOutcomes[0].status,"deferred");
  assert.deepEqual(calls,[]);
});

test("manager only enrolls a signed private refresh under separately scoped authority",async()=>{
  const {row,env,client,stageSelection:selection,qualification:q,now,observationWindows}=pilotFixture();
  const id=row.external_org_id, stamp=h=>new Date(now-h*3600000).toISOString();
  Object.assign(row,{enabled:true,last_sync_status:"success",last_successful_sync_at:stamp(13),
    last_sync_attempt_at:stamp(13.1),disabled_reason:"Controlled multistate pilot: observing rosters without dog writes"});
  const qualificationReport={...q,selection_generated_at:selection.generated_at,selection_fingerprint:selection.generated_at+":"+id,
    reconciliation:undefined,organizations:[{...q.organizations[0],fetched:40}],
    private_enrollment:{source:row.id,shelter:row.shelter_id,previous_finish:row.last_successful_sync_at,
      started:now-360000,...impactEvidence(40,40,28,false,{suitable:69,strong:27,underserved:22},"standard")}};
  qualificationReport.pilot_signature=require("./pilot-observations.cjs").signReport(env.RESCUEGROUPS_API_KEY,
    selection,qualificationReport,JSON.parse(env.RG_PILOT_PUBLIC_POLICY).organizations[id]);
  const invoke=()=>manager.runManager({selection,qualificationReport,env,now,createDbClient:()=>client,
    args:manager.parseArguments(["node","manage","enroll-private","--org-ids="+id,"--confirm-production-change=ENROLL-PRIVATE"])});
  await assert.rejects(invoke(),/authorization_scope_mismatch/);
  assert.equal(observationWindows.length,0);
  env.RG_SOURCE_CHANGE_AUTHORIZED_ACTIONS="enroll-private";
  env.RG_SOURCE_CHANGE_AUTHORIZATION_EXPIRES_AT=stamp(-23);
  await invoke();
  assert.equal(observationWindows.length,1);
  assert.equal(observationWindows[0].name,"enroll_private_expansion_observation");
  assert.equal(observationWindows[0].args.p_previous_finish,stamp(13));
  assert.equal(row.publication_eligible,false);
});

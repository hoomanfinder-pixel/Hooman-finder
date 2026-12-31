import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run, options, checkpointBudget, compareBatches } from "./qualify-expansion.mjs";
import { chooseCoverage, checkScope, checkObservations, rank } from "./expansionQualification.mjs";
import { authorizationLifecycleExpiresAt, validateSelection } from "./dry-run-rescuegroups-pilot.cjs";
import { validateQualificationReport } from "./manage-rescuegroups-pilot.cjs";
import { DAY } from "./inventoryProviders.mjs";

const readJson = file => JSON.parse(fs.readFileSync(file));
const png = Buffer.from("89504e470d0a1a0a0000000d494844520000008000000080", "hex");
function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hf-pipeline-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const out = path.join(tmp, "out");
  const args = { out, env: path.join(tmp, ".env"), policy: path.join(tmp, "policy"), "org-ids": "123" };
  const file = key => path.join(out, key + ".json");
  const grant = { website: "https://home.example/", evidence: "review-reference", display: true, images: true,
    probe: true, placement: "GA", adoptionOrigins: ["https://adopt.example"], imageOrigins: ["https://photo.example"] };
  const policy = { terms: "2026-11-24", reviewed: true, identityReadComplete: true, organizations: { 123: grant },
    authorization: { RG_RESCUEGROUPS_AUTHORIZATION_STATUS: "verified", RG_RESCUEGROUPS_AUTHORIZATION_ID: "test-reference",
      RG_RESCUEGROUPS_AUTHORIZED_ACTIONS: "discovery,dry-run", RG_RESCUEGROUPS_AUTHORIZED_ORG_IDS: "123",
      RG_RESCUEGROUPS_AUTHORIZATION_ISSUED_AT: new Date(Date.now()-10000).toISOString(),
      RG_RESCUEGROUPS_AUTHORIZATION_EXPIRES_AT: new Date(Date.now()+DAY).toISOString() } };
  const writePolicy = () => fs.writeFileSync(args.policy, JSON.stringify(policy), { mode: 0o600 });
  writePolicy();
  fs.writeFileSync(args.env, "VITE_SUPABASE_URL=https://db.example\nVITE_SUPABASE_ANON_KEY=anon-key\nSUPABASE_SERVICE_ROLE_KEY=service-key\nRESCUEGROUPS_API_KEY=provider-key");
  const animal = id => ({ id, type: "animals", relationships: {
    orgs: { data: { type: "orgs", id: "123" } }, locations: { data: [{ type: "locations", id: "444" }] }
  }, attributes: { name: "Pippin", description: "Friendly dog. Loves playing ball. Good with kids, dogs and cats.",
    url: "https://adopt.example/pet/" + id, photoUrl: "https://photo.example/pet/" + id,
    ageString: "3 years", sizeGroup: "Medium", breedString: "Mixed Breed", isDogsOk: true, isCatsOk: true,
    isKidsOk: true, isHousetrained: true, energyLevel: "Moderate" } });
  const roster = { meta: { count: 2, countReturned: 2, limit: 100, pageReturned: 1, pages: 1 },
    data: [animal("88201"),animal("88202")], included: [
      { type: "orgs", id: "123", attributes: { name: "Sample Rescue", state: "GA", city: "Atlanta", website: grant.website } },
      { type: "locations", id: "444", attributes: { state: "GA" } }
    ] };
  const tables = { dogs: [], shelters: [], ingestion_sources: [] };
  const calls = [];
  const request = async (input, init) => {
    const url = new URL(input);
    assert.equal(init.redirect, "error");
    if (url.hostname === "db.example") {
      assert.equal(init.method, "GET");
      const isPublic = url.searchParams.has("adoptable");
      assert.equal(new Headers(init.headers).get("apikey"), isPublic ? "anon-key" : "service-key");
      const rows = isPublic ? [] : tables[url.pathname.split("/").pop()];
      return Response.json(rows, { headers: { "content-range": "*/" + rows.length } });
    }
    assert.equal(url.hostname, "api.rescuegroups.org");
    assert.equal(init.method, "POST");
    assert.equal(init.headers.Authorization, "provider-key");
    const body = JSON.parse(init.body).data;
    assert.deepEqual(body.fields.locations, ["state"]);
    assert.equal(body.filters[0].criteria, "123");
    return Response.json(roster);
  };
  const read = async (url, opts) => {
    calls.push(url);
    assert.equal(opts.maxRedirects, 0);
    assert.ok(!JSON.stringify(opts).includes("-key"));
    const image = url.includes("photo.example");
    return { response: { headers: new Headers({ "content-type": image ? "image/png" : "text/html" }) },
      body: image ? png : Buffer.from("Adopt Pippin " + url.split("/").pop()) };
  };
  let clock = Date.now();
  const deps = { request, read, now: () => (clock += 1100) };
  return { args, policy, writePolicy, grant, tables, roster, deps, calls, file, go: () => run(args, deps) };
}

test("provider authorization freshness bounds reconciliation without inventing provider expiry", () => {
  const checkedAt = Date.parse("2026-12-30T23:34:53.450Z");
  const standing = { RG_RESCUEGROUPS_AUTHORIZATION_REVALIDATED_AT: new Date(checkedAt).toISOString() };
  assert.equal(authorizationLifecycleExpiresAt(standing), checkedAt + 30 * DAY);
  assert.equal(authorizationLifecycleExpiresAt({ ...standing,
    RG_RESCUEGROUPS_PROVIDER_EXPIRES_AT: new Date(checkedAt + 7 * DAY).toISOString() }), checkedAt + 7 * DAY);
  assert.equal(authorizationLifecycleExpiresAt({ ...standing,
    RG_RESCUEGROUPS_PROVIDER_EXPIRES_AT: new Date(checkedAt + 45 * DAY).toISOString() }), checkedAt + 30 * DAY);
  assert.equal(authorizationLifecycleExpiresAt({ ...standing,
    RG_RESCUEGROUPS_PROVIDER_EXPIRES_AT: "invalid" }), null);
});

test("complete scoped roster produces validated private manager inputs and resumes without more public requests", async t => {
  const f = fixture(t);
  const first = await f.go();
  assert.equal(first.public_requests, 4);
  assert.equal(first.candidates[0].verified, 2);
  assert.ok(first.candidates[0].gains.suitable > 0);
  const selection = readJson(f.file("123-selection"));
  const report = readJson(f.file("123-qualification"));
  assert.equal(report.summary.would_insert, 2);
  assert.deepEqual(validateSelection(selection).organizationIds, ["123"]);
  assert.ok(validateQualificationReport(report, selection, selection.selected));
  const second = await f.go();
  assert.equal(second.public_requests, 4);
  assert.deepEqual(readJson(f.file("123-selection")), selection);
  assert.equal(f.calls.length, 4);
  assert.equal(first.coverage_at, second.coverage_at);
  for (const file of fs.readdirSync(f.args.out)) {
    const target = path.join(f.args.out, file);
    assert.equal(fs.statSync(target).mode & 0o777, 0o600);
    assert.doesNotMatch(fs.readFileSync(target, "utf8"), /provider-key|service-key|Pippin|88201|review-reference|test-reference|photo\.example/);
  }
  f.roster.data[0].attributes.url = "https://adopt.example/pet/99555";
  const next = await f.go();
  assert.equal(next.candidates[0].verified, 1);
  assert.equal(next.candidates[0].withheld.destination, 1);
  assert.equal(readJson(f.file("123-qualification")).summary.accepted, 1);
});

test("fresh requalification can renew evidence for one exactly matching private staged source", async t => {
  const f = fixture(t);
  f.args["refresh-staged"] = "true";
  const source = { id: "private-source", source_type: "rescuegroups", external_org_id: "123",
    display_name: "Sample Rescue", enabled: true, publication_eligible: false,
    disabled_reason: "Controlled multistate pilot: observing rosters without dog writes", last_sync_status: "success",
    shelter_id: "private-shelter", last_sync_attempt_at: new Date().toISOString(), last_successful_sync_at: new Date().toISOString() };
  f.tables.ingestion_sources.push(source);
  f.tables.shelters.push({ id: source.shelter_id, rescuegroups_org_id: "123", name: "Sample Rescue", city: "Atlanta",
    state: "GA", website: f.grant.website });
  const result = await f.go();
  assert.equal(result.mode, "read_only");
  assert.equal(result.candidates[0].verified, 2);
  const selection = readJson(f.file("123-selection"));
  assert.equal(selection.selected[0].dog_count, 2);
  assert.equal(selection.selected[0].source_activation, "not_performed");
  assert.equal(selection.selected[0].dog_publication, "not_performed");
  const qualification = readJson(f.file("123-qualification"));
  assert.equal(qualification.reconciliation, undefined);
  assert.ok(validateQualificationReport(qualification, selection, selection.selected));
  assert.equal(source.publication_eligible, false);
  assert.equal(source.enabled, true);
  assert.deepEqual(options(["--env=x", "--policy=p", "--org-ids=123", "--out=o", "--refresh-staged=true"])["refresh-staged"], "true");
  assert.throws(() => options(["--env=x", "--policy=p", "--org-ids=123", "--out=o", "--refresh-staged=true", "--interval-minutes=720"]), /invalid_refresh_staged_scope/);
});

test("staged requalification rejects publication, identity, shelter or existing dog conflicts", async t => {
  for (const change of [
    f => { f.tables.ingestion_sources.push({ id:"source", external_org_id:"123", display_name:"Sample Rescue", enabled:true,
      publication_eligible:true, disabled_reason:"Controlled multistate pilot: per-listing verification required", last_sync_status:"success", shelter_id:"s" });
      f.tables.shelters.push({ id:"s", rescuegroups_org_id:"123", name:"Sample Rescue", city:"Atlanta", state:"GA", website:f.grant.website }); },
    f => { f.tables.ingestion_sources.push({ id:"source", external_org_id:"123", display_name:"Wrong Rescue", enabled:true,
      publication_eligible:false, disabled_reason:"Controlled multistate pilot: observing rosters without dog writes", last_sync_status:"success", shelter_id:"s" });
      f.tables.shelters.push({ id:"s", rescuegroups_org_id:"123", name:"Wrong Rescue", city:"Atlanta", state:"GA", website:f.grant.website }); },
    f => { f.tables.ingestion_sources.push({ id:"source", external_org_id:"123", display_name:"Sample Rescue", enabled:true,
      publication_eligible:false, disabled_reason:"Controlled multistate pilot: observing rosters without dog writes", last_sync_status:"success", shelter_id:"s" });
      f.tables.shelters.push({ id:"s", rescuegroups_org_id:"123", name:"Sample Rescue", city:"Atlanta", state:"GA", website:f.grant.website });
      f.tables.dogs.push({ id:"d", ingestion_source_id:"source", rescuegroups_org_id:"123" }); },
  ]) {
    const f = fixture(t); f.args["refresh-staged"] = "true"; change(f);
    await assert.rejects(f.go(), /refresh_requires_matching_private_staged_source|private_inventory_exposure/);
    assert.ok(!fs.existsSync(f.file("123-selection")));
  }
});

test("missing, expired and wildcard-only authorizations fail before transport", async t => {
  const f = fixture(t);
  assert.throws(() => checkScope(f.policy, ["123", "123"]), /invalid_scope/);
  assert.throws(() => checkScope(f.policy, ["1", "2", "3"]), /invalid_scope/);
  f.policy.authorization.RG_RESCUEGROUPS_AUTHORIZED_ORG_IDS = "*";
  f.writePolicy();
  await assert.rejects(f.go(), /scope_mismatch/);
  f.policy.authorization.RG_RESCUEGROUPS_PROVIDER_EXPIRES_AT = new Date(0).toISOString();
  assert.throws(() => checkScope(f.policy, ["123"]), /expired/);
  assert.throws(() => checkScope({}, ["123"]), /review_required/);
  assert.ok(!fs.existsSync(f.args.out));
  assert.throws(() => options(["--enable"]), /invalid_argument/);
});

test("partial or excessive pagination cannot leave a usable qualification", async t => {
  const f = fixture(t);
  await f.go();
  f.roster.meta.pageReturned = 2;
  await assert.rejects(f.go(), /returned page/);
  assert.equal(readJson(f.file("state")).state.failure, "incomplete_roster");
  assert.ok(!fs.existsSync(f.file("123-qualification")));
  f.roster.meta.count = 251;
  await assert.rejects(f.go(), /raw_roster_limit/);
  assert.equal(f.calls.length, 4);
});

test("shelter, existing identity, reused destination, missing rights and placement all withhold proof", async t => {
  for (const [fault,reason] of [
    [f => f.tables.shelters.push({ id: "s", name: "Sample Rescue", state: "GA", city: "Atlanta" }), "shelter_conflict"],
    [f => f.tables.dogs.push({ id: "d", source: "rescuegroups", external_id: "88202" }), "existing_duplicate"],
    [f => { f.roster.data[1].attributes.url = f.roster.data[0].attributes.url; }, "roster_duplicate"],
    [f => { f.grant.probe = false; f.writePolicy(); }, "listing_rights_unverified"],
    [f => { f.roster.included[1].attributes.state = "AL"; }, "placement_unverified"]
  ]) {
    const f = fixture(t);
    fault(f);
    const [row] = (await f.go()).candidates;
    assert.equal(row.verified, 0);
    assert.ok(row.withheld[reason], JSON.stringify(row));
    assert.equal(f.calls.length, 0);
    assert.ok(!fs.existsSync(f.file("123-qualification")));
  }
});

test("recovery rejects tampered proofs, unsafe paths and changed policy", async t => {
  const f = fixture(t);
  await f.go();
  f.grant.probe = false;
  f.writePolicy();
  await assert.rejects(f.go(), /checkpoint_mismatch/);
  f.grant.probe = true;
  f.writePolicy();
  const checkpoint = readJson(f.file("state"));
  checkpoint.state.budget.calls = 0;
  fs.writeFileSync(f.file("state"), JSON.stringify(checkpoint));
  await assert.rejects(f.go(), /checkpoint_mismatch/);
  f.args.out = path.resolve("reports", "fixture");
  await assert.rejects(f.go(), /outside_public_repository/);
  fs.chmodSync(f.args.policy, 0o644);
  await assert.rejects(f.go(), /private_permissions/);
});

test("resume does not reset rate blocks, elapsed time or the shared 64-request counter", async () => {
  const state = { budget: { calls: 62, blocked: [] } };
  let time = Date.now(), attempted = 0;
  const read = async () => { attempted++; throw Error("http_429"); };
  const get = url => checkpointBudget(state, () => {}, read, () => time).get(url);
  await assert.rejects(get("https://a.example/1"), /429/);
  await assert.rejects(get("https://a.example/2"), /host_blocked/);
  time += 90001;
  await assert.rejects(get("https://b.example/1"), /probe_budget/);
  time -= 100;
  await assert.rejects(get("https://b.example/1"), /429/);
  await assert.rejects(get("https://c.example/1"), /probe_budget/);
  assert.equal(attempted, 2);
});

test("expired coverage regenerates from one snapshot and ranking favors incremental gains", () => {
  const snapshot = { candidate_rows: [], public_dogs: [], query_rows: 0, reference_timestamp: new Date().toISOString() };
  const fresh = chooseCoverage(snapshot);
  assert.equal(chooseCoverage(snapshot, fresh), fresh);
  fresh.verification.reference_timestamp = new Date(Date.now() - DAY - 10000).toISOString();
  assert.equal(chooseCoverage(snapshot, fresh).verification.reference_timestamp, snapshot.reference_timestamp);
  assert.equal(rank([{ verified: 32, gains: { suitable: 1 } }, { verified: 9, gains: { suitable: 2 } }])[0].verified, 9);
});

test("private requalification binds two consecutive zero-write observations and the original selection", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() - 800*60000 });
  const f = fixture(t);
  await f.go();
  t.mock.timers.tick(800*60000);
  const initial = readJson(f.file("123-selection"));
  const now = Date.now();
  const at = minutes => new Date(now - minutes*60000).toISOString();
  const selection = initial;
  f.args["staged-selection"] = path.join(f.args.out, "prior.json");
  fs.writeFileSync(f.args["staged-selection"], JSON.stringify(selection), { mode: 0o600 });
  f.args.out += "-staged";
  const run = minutes => ({ started_at: at(minutes), finished_at: at(minutes-1), status: "success", fetched_count: 2,
    filtered_count: 2, failed_count: 0, inserted_count: 0, updated_count: 0, stale_marked_count: 0 });
  const source = { id: "source", source_type: "rescuegroups", external_org_id: "123", display_name: "Sample Rescue",
    enabled: true, publication_eligible: false, shelter_id: "s", last_sync_attempt_at: at(5),
    last_successful_sync_at: at(4), last_sync_status: "success",
    disabled_reason: "Controlled multistate pilot: observing rosters without dog writes" };
  f.tables.ingestion_sources.push(source);
  f.tables.shelters.push({ id: "s", name: source.display_name, city: "Atlanta", state: "GA", website: f.grant.website, rescuegroups_org_id: "123" });
  f.tables.ingestion_runs = [run(5)];
  await assert.rejects(f.go(), /interval_required/);
  f.args["interval-minutes"] = "719";
  await assert.rejects(f.go(), /interval_required/);
  f.args["interval-minutes"] = "720";
  await assert.rejects(f.go(), /two_observations_required/);
  f.tables.ingestion_runs.push(run(20));
  await assert.rejects(f.go(), /interval_pending/);
  f.tables.ingestion_runs[1] = run(726);
  for (const change of [{ status: "partial" }, { updated_count: 1 }, { inserted_count: 1 }, { stale_marked_count: 1 },
    { filtered_count: 1 }, { failed_count: 1 }]) {
    assert.throws(() => checkObservations([run(5), { ...run(726), ...change }], source, selection, 720, now), /mismatch/);
  }
  assert.throws(() => checkObservations([run(5), { ...run(726), started_at: at(805) }], source, selection, 720, now), /two_observations_required/);
  const refreshed = await f.go();
  assert.equal(refreshed.candidates[0].verified, 2);
  assert.ok(refreshed.candidates[0].reasons.includes("below_25_dogs"));
  assert.ok(!fs.existsSync(path.join(f.args.out, "123-qualification.json")));
  assert.deepEqual(readJson(path.join(f.args.out, "123-selection.json")), selection);
  f.roster.data.push({ ...f.roster.data[1], id: "88203", attributes: { ...f.roster.data[1].attributes,
    url: "https://adopt.example/pet/88203", photoUrl: "https://photo.example/pet/88203" } });
  f.roster.meta.count = f.roster.meta.countReturned = 3;
  await assert.rejects(f.go(), /staged_roster_changed/);
  assert.ok(!fs.existsSync(path.join(f.args.out, "123-qualification.json")));
  f.args["inspect-staged"] = f.args["staged-selection"];
  await assert.rejects(f.go(), /invalid_inspection_scope/);
  delete f.args["staged-selection"];
  delete f.args["interval-minutes"];
  f.args.out += "-inspect";
  const inspection = await f.go();
  assert.equal(inspection.mode, "inspection_only");
  assert.equal(inspection.candidates[0].verified, 3);
  assert.ok(inspection.candidates[0].reasons.includes("staged_roster_changed"));
  assert.ok(!fs.readdirSync(f.args.out).some(name => /-selection|-qualification|observations/.test(name)));
  assert.throws(() => compareBatches([f.args.out], f.args.out + ".json"), /incompatible_rankings/);
  source.publication_eligible = true;
  await assert.rejects(f.go(), /staged_identity_changed/);
});

test("failed attempt can resume after transport recovery without a new policy or artifact", async t => {
  const f = fixture(t);
  const request = f.deps.request;
  f.deps.request = (url, init) => init.method === "POST" ? new Response("sensitive", { status: 503 }) : request(url, init);
  await assert.rejects(f.go(), /provider_http_503/);
  const { state } = readJson(f.file("state"));
  assert.equal(state.stage, "discovery");
  assert.equal(state.failure, "provider_http_503");
  f.deps.request = request;
  assert.equal((await f.go()).provider_requests, 2);
  assert.equal(readJson(f.file("state")).state.failure, undefined);
});

test("offline ranking compares independent gains and rejects duplicated or incompatible reports", async t => {
  const f = fixture(t);
  const a = await f.go();
  const b = { ...a, candidates: [{ ...a.candidates[0], org_id: "999", gains: { suitable: 100, strong: 30 } }] };
  const other = f.args.out + "-other";
  const output = f.args.out + "-ranking.json";
  fs.mkdirSync(other);
  const write = () => fs.writeFileSync(path.join(other, "ranked.json"), JSON.stringify(b));
  write();
  assert.throws(() => compareBatches([f.args.out, f.args.out], output), /duplicate_ranking/);
  assert.deepEqual(compareBatches([f.args.out, other], output), { ranked: 2 });
  assert.equal(readJson(output).candidates[0].org_id, "999");
  b.baseline++;
  write();
  assert.throws(() => compareBatches([f.args.out, other], output), /incompatible_rankings/);
});

test("a material change invalidates just that listing even at unchanged count and URLs", async t => {
  const f = fixture(t);
  await f.go();
  f.roster.data[0].attributes.description += " Requires a fenced yard.";
  const report = await f.go();
  assert.equal(report.public_requests,6);
  assert.deepEqual(f.calls.slice(4),f.calls.slice(0,2));
  assert.equal(report.candidates[0].roster_changed,true);
});

test("no listing grant gives screening estimates only, never probes or manager artifacts", async t => {
  const f = fixture(t);
  f.policy.organizations = {};
  f.writePolicy();
  const { candidates:[row] } = await f.go();
  assert.equal(row.screening_only.unverified,2);
  assert.equal(row.gains.suitable,0);
  assert.equal(f.calls.length,0);
  assert.equal(fs.existsSync(f.file("123-qualification")),false);
});

test("private evidence cannot be written inside a different worktree", async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(path.dirname(f.args.out),".git"), "gitdir: fixture");
  await assert.rejects(f.go(), /unsafe_repository_path/);
});

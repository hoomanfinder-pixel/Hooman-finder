import test from "node:test";
import assert from "node:assert/strict";
import { buildNationwideCoverageReport } from "./nationwideCoverageReport.mjs";
import { rehearse, pick, gapOrder, trustedFetch } from "./inventoryAgent.mjs";
import { DAY, verifyListing, independentSurvey, probeBudget } from "./inventoryProviders.mjs";
import { inventoryBriefing } from "./operationsCoordinator.mjs";
import { createFeedClient } from "./discover-rescuegroups-pilot.cjs";
import fs from "node:fs";

const now = Date.now();
const coverage = buildNationwideCoverageReport({ publicDogs: [], candidateRows: [], referenceTimestamp: new Date(now).toISOString() });
const history = () => Object.create(null);
const grant = { display: true, images: true, probe: true, evidence: "fixture", placement: "GA",
  website: "https://fixture.example", adoptionOrigins: ["https://fixture.example"], imageOrigins: ["https://photos.example"] };
const policy = { terms: "2026-11-24", reviewed: true, identityReadComplete: true, maxRequests: 180,
  authorization: {
    RG_RESCUEGROUPS_AUTHORIZATION_STATUS: "verified", RG_RESCUEGROUPS_AUTHORIZATION_ID: "private-fixture",
    RG_RESCUEGROUPS_AUTHORIZATION_ISSUED_AT: new Date(now - 1000).toISOString(),
    RG_RESCUEGROUPS_AUTHORIZATION_EXPIRES_AT: new Date(now + DAY).toISOString(),
    RG_RESCUEGROUPS_AUTHORIZED_ACTIONS: "discovery,dry-run", RG_RESCUEGROUPS_AUTHORIZED_ORG_IDS: "*,123"
  }, organizations: { "123": grant } };
const env = { INVENTORY_READ_KEY: "fixture-reader", VITE_SUPABASE_ANON_KEY: "fixture-public", RESCUEGROUPS_API_KEY: "fixture-provider",
  VITE_SUPABASE_URL: "https://db.example", INVENTORY_HISTORY_KEY: "private-fixture".repeat(3) };
const png = Buffer.from("89504e470d0a1a0a0000000d494844520000008000000080","hex");
const page = (text, type = "text/html") => ({ body: Buffer.from(text), response: { headers: new Headers({ "content-type": type }) } });
const get = async url => url.startsWith("https://photos.example") ? page(png,"image/png") :
  page("Adopt dog Scout " + url.split("/").pop());
const animal = id => ({
  id, type: "animals", relationships: { orgs: { data: { type: "orgs", id: "123" } } },
  attributes: { name: "Scout", description: "Friendly dog. House trained. Good with cats and dogs. Good with kids.",
    ageString: "3 years", sizeGroup: "Medium", breedString: "Mixed Breed", isHousetrained: true,
    isDogsOk: true, isKidsOk: true, isCatsOk: true, energyLevel: "Moderate", activityLevel: "Moderately Active",
    photoUrl: "https://photos.example/dog/" + id, url: "https://fixture.example/adopt/" + id }
});
function fixture({ past = [], invalidRoster = false } = {}) {
  const calls = [];
  const request = async (input, init) => {
    const url = new URL(input);
    assert.equal(init.redirect, "error");
    calls.push([url.hostname, init.method || "GET"]);
    if (url.hostname === "db.example") {
      assert.equal(init.method, "GET");
      const rows = url.searchParams.get("select")?.startsWith("id,source,rescuegroups_id") ? past : [];
      return Response.json(rows, { headers: { "content-range": "*/" + rows.length } });
    }
    assert.equal(url.hostname, "api.rescuegroups.org");
    const roster = init.method === "POST";
    return Response.json({
      meta: { count: 2, pages: 1, countReturned: 2, pageReturned: roster && invalidRoster ? 2 : 1, limit: roster ? 100 : 250 },
      data: [animal("10101"),animal("20202")],
      included: [{ type: "orgs", id: "123", attributes: { name: "Synthetic Rescue", city: "Atlanta", state: "GA", website: grant.website } }]
    });
  };
  return { request, calls, coverage, history: history(), get, policy, env };
}

test("real discovery, selection, roster, validation and matcher in memory only", async () => {
  const params = fixture({ past: [{ id: "x", source: "rescuegroups", external_id: "20202" }] });
  const result = await rehearse(params);
  console.log("Synthetic rehearsal", JSON.stringify(result));
  assert.equal(result.status, "rehearsed");
  assert.equal(result.net_new, 1);
  assert.equal(result.withheld.duplicate, 1);
  assert.equal(result.fetched, 2);
  assert.deepEqual(result.gains, { suitable: 2, strong: 1, underserved: 1 });
  assert.equal(result.requests, 2);
  assert.equal(params.calls.filter(([, method]) => method === "POST").length, 1);
  assert.doesNotMatch(JSON.stringify([result,params.history]), /Scout|example|private-fixture|Synthetic Rescue|"10101"|"20202"/);
});

test("missing authorization and stale or changed coverage stop before any IO", async () => {
  const params = fixture();
  assert.equal((await rehearse({ ...params, policy: null })).status, "permission_required");
  await assert.rejects(rehearse({ ...params, policy: { ...policy, authorization: {} } }), /authorization/);
  await assert.rejects(rehearse({ ...params, coverage: { ...coverage, matcher_revision: "old" } }), /coverage/);
  assert.throws(() => gapOrder(coverage, now + DAY + 1000), /coverage/);
  assert.equal(params.calls.length, 0);
});

test("wildcard scope does not authorize dry runs and missing rights block probes", async () => {
  for (const change of [{ authorization: { ...policy.authorization, RG_RESCUEGROUPS_AUTHORIZED_ORG_IDS: "*" } },
    { organizations: { "123": { ...grant, images: false } } }]) {
    const params = fixture();
    const result = await rehearse({ ...params, policy: { ...policy, ...change } });
    assert.equal(result.status, "no_selection");
    assert.equal(result.scope, 1);
    assert.equal(params.calls.length, 3);
  }
});

test("incomplete roster never becomes a net gain", async () => {
  const result = await rehearse(fixture({ invalidRoster: true }));
  assert.equal(result.status, "unverified_roster");
  assert.equal(result.net_new, undefined);
});

test("rejects known and ambiguous identities, enforces cooldown and actual roster limits", () => {
  function org(id, dogs, name = "Group" + id) {
    return { name, org_id: String(id), dog_count: dogs, state: "GA", state_basis: "organization_directory",
      qualified: true, qualification_status: "qualified_for_manual_review", rejection_reasons: [], score: 99 };
  }
  const list = [org(1, 100),org(2, 150),org(3, 15),org(4, 2,"same"),org(5, 2,"same"),org(6, 10),org(7, 20),org(8, 300)];
  const discovery = { organizations: list, generated_at: new Date(now).toISOString(), discovery: { status: "complete" } };
  const h = { "2": { status: "blocked", until: now + 10000 } };
  const select = time => pick(discovery, coverage, Object.fromEntries(list.map(o => [o.org_id,grant])), h, x => x, time,
    [{ name: "Group6" }], [{ display_name: "Group7" }]);
  assert.deepEqual(select(now).selection.selected.map(x => x.org_id), ["1","3"]);
  assert.equal(select(now).counts.rejected, 5);
  assert.equal(select(now + 10001).selection.estimated_candidate_dogs, 250);
});

test("strict discovery retrieves 251 IDs and rejects overlap and page drift", async () => {
  for (const fault of ["none","duplicate","page"]) {
    let index = 0;
    const client = createFeedClient({ apiKey: "test", config: { strictPagination: true,
      maxRequests: 2, maxRuntimeMs: 10000, maxRetries: 0, timeoutMs: 1000, requestIntervalMs: 0 },
      fetchImpl: async () => {
        index++;
        const data = index === 1 ? Array.from({ length: 250 }, (_, i) => ({ id: String(i+1) })) :
          [{ id: fault === "duplicate" ? "1" : "251" }];
        return Response.json({ data, meta: { count: 251, pages: 2, limit: 250, countReturned: data.length,
          pageReturned: fault === "page" ? 1 : index } });
      } });
    if (fault === "none") {
      const result = await client.fetchNationalFeed();
      assert.equal(result.fetchedCount, 251);
      fs.rmSync(result.snapshotDir, { recursive: true });
    } else await assert.rejects(client.fetchNationalFeed(), /incomplete_snapshot/);
  }
});

test("untrusted destinations, spoofed images, unavailable text and private policy never grant approval", async () => {
  const dog = { name: "Scout", adoption_url: "https://fixture.example/dog/123", photo_url: "https://photos.example/img",
    rescuegroups_id: "123", placement_state: "GA", shelter_website: grant.website };
  let calls = 0;
  const denied = async () => { calls++; };
  assert.equal(await verifyListing(dog, { ...grant, images: false }, denied), "rights");
  assert.equal(await verifyListing({ ...dog, adoption_url: "https://other.example/123" }, grant, denied), "unverified");
  assert.equal(calls, 0);
  assert.equal(await verifyListing(dog, grant, async () => page("Scout 123 already adopted")), "destination");
  assert.equal(await verifyListing(dog, grant, async () => page("Adopt Scout 123")), "image");
  assert.equal(await verifyListing(dog, grant, get), "verified");
});

test("independent metadata, distinct counts, blocked integrations and cooldowns stay isolated", async () => {
  const h = history();
  const read = async url => {
    if (url.includes("catalog")) return page(JSON.stringify({ results: [
      { resource: { id: "abcd-1234", name: "Adoptable pets" }, metadata: { domain: "data.city.gov" } },
      { resource: { id: "qwer-1234", name: "Adoptable pets" }, metadata: { domain: "bad.example" } }
    ] }));
    if (url.includes("sheltermanager")) return page("json_adoptable_animals");
    if (url.includes("nokillnetwork")) throw Error("blocked");
    return page(JSON.stringify([{ total: 4, ids: url.includes("kingcounty") ? 3 : 4, links: 2 }]));
  };
  const first = await independentSurvey(read, h, now, ["asm","nokill"]);
  assert.equal(first.feeds.king.status, "unverified");
  assert.equal(first.feeds.montgomery.dogs, 4);
  assert.deepEqual(first.catalog, ["data.city.gov/abcd-1234"]);
  assert.equal(first.integrations.asm, "documentation");
  const second = await independentSurvey(read, h, now + DAY, ["asm","nokill"]);
  assert.deepEqual(second.catalog, []);
  assert.equal(second.integrations.nokill, "deferred");
});

test("host, method, request count, history and briefing boundaries", async () => {
  const call = trustedFetch("https://db.example/rest/v1/", async () => 1, 3, "GET");
  await assert.rejects(call("https://other.example/rest/v1/"), /scope/);
  await assert.rejects(call("https://db.example/rest/v1/dogs", { method: "POST" }), /scope/);
  assert.equal(await call("https://db.example/rest/v1/dogs"), 1);
  await assert.rejects(call("https://db.example/rest/v1/dogs"), /scope/);
  const b = probeBudget(async () => true);
  for (let i = 0; i < 64; i++) await b.get("https://h" + i + ".example/");
  await assert.rejects(b.get("https://over.example/"), /budget/);
  const report = { run: "2", attempt: "1", rescuegroups: { status: "unsafe", net_new: "private-fixture" }, independent: {} };
  assert.doesNotMatch(inventoryBriefing(report,"2","1").join(" "), /unsafe|private-fixture/);
  assert.deepEqual(inventoryBriefing(report,"1","1"), ["Inventory rehearsal unavailable."]);
});

test("independent provider checks require matching permission and never emit listings or keys", async () => {
  const { sampleIntegrations } = await import("./inventoryProviders.mjs");
  const issued = new Date(now - DAY).toISOString(), expires = new Date(now + DAY).toISOString();
  const permission = { verified: true, reference: "private", action: "aggregate-only", issued, expires };
  const input = { env: { INVENTORY_ASM_KEY: "never-log", INVENTORY_NOKILL_KEY: "never-log" }, history: history(), now };
  let calls = 0;
  const request = async (url, options) => {
    calls++;
    assert.equal(options.redirect, "error");
    assert.ok(!url.includes("never-log"));
    if (url.includes("sheltermanager")) {
      assert.equal(options.body.get("method"), "json_adoptable_animals");
      return Response.json([{ ID: 42, SPECIESNAME: "Dog" },{ ID: 43, SPECIESNAME: "Cat" }]);
    }
    return Response.json({ pets: [{ id: 11, name: "Secret dog", section: "adoption", country: "US", species: "dog", state: "MI" }] });
  };
  await sampleIntegrations({ ...input, request });
  assert.equal(calls, 0);
  input.env.INVENTORY_RESEARCH = JSON.stringify({ asm: { ...permission, account: "abc123" }, nokill: { ...permission, state: "MI" } });
  const result = await sampleIntegrations({ ...input, request });
  assert.equal(result.asm.dogs, 1);
  assert.equal(result.nokill.dogs, 1);
  assert.doesNotMatch(JSON.stringify(result), /Secret|never-log|abc123|private/);
  await sampleIntegrations({ ...input, request, now: now + 2 * DAY });
  assert.equal(calls, 2);
});

test("host rate limit stops further probes, discovery delay does not consume validation time", async () => {
  let elapsed = 0, calls = 0;
  const b = probeBudget(async () => { calls++; throw Error("http_429"); }, () => elapsed);
  elapsed = 180000;
  await assert.rejects(b.get("https://org.example/adopt"), /http_429/);
  await assert.rejects(b.get("https://org.example/other"), /host_blocked/);
  assert.equal(calls, 1);
  elapsed += 90001;
  await assert.rejects(b.get("https://photos.example/image"), /budget/);
});

test("weekly job preserves read-only permissions and forwards sanitized same-run results", async () => {
  const yaml = await import("js-yaml");
  const workflow = yaml.load(fs.readFileSync(".github/workflows/nationwide-coverage-audit.yml", "utf8"));
  assert.deepEqual(workflow.permissions, { contents: "read", actions: "read" });
  const step = workflow.jobs.audit.steps.find(item => item.id === "inventory");
  assert.equal(step["timeout-minutes"], 2);
  assert.equal(step["continue-on-error"], true);
  assert.doesNotMatch(JSON.stringify(step), /secrets\.|SUPABASE|OPENAI|RESCUEGROUPS|INVENTORY_POLICY|manage-rescuegroups/);
  assert.match(step.if, /refs\/heads\/main/);
  for (const item of workflow.jobs.audit.steps.filter(item => item.uses?.startsWith("actions/github-script"))) {
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    assert.doesNotThrow(() => new AsyncFunction("github","context","core", item.with.script));
  }
  const { execFileSync } = await import("node:child_process");
  const os = await import("node:os");
  const dir = fs.mkdtempSync(os.tmpdir() + "/hf-inventory-cli-");
  try {
    fs.writeFileSync(dir + "/inventory.json", JSON.stringify({ run: "209", attempt: "1", rescuegroups: { status: "permission_required" },
      independent: { feeds: { king: { status: "accessible", dogs: 9 } }, extra: "private-credential" } }));
    const summary = execFileSync(process.execPath, ["scripts/run-operations-coordinator.mjs", "--mode=weekly", "--run-id=209",
      "--inventory=" + dir + "/inventory.json", "--output=" + dir], { encoding: "utf8", env: { GITHUB_RUN_ATTEMPT: "1" } });
    assert.match(summary, /9 King County/);
    assert.match(summary, /permission required/);
    assert.doesNotMatch(fs.readFileSync(dir + "/report.json","utf8"), /private-credential/);
  } finally { fs.rmSync(dir, { recursive: true }); }
});

test("worker restores trusted prior history, suppresses repeated leads, and keeps public research on missing evidence", async () => {
  const { execFileSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { tmpdir } = await import("node:os");
  const root = fs.mkdtempSync(tmpdir() + "/inventory-history-");
  const worker = fileURLToPath(new URL("./run-inventory-agent.mjs", import.meta.url));
  const verifier = fileURLToPath(new URL("./shelter-logo-validator.cjs", import.meta.url));
  try {
    fs.writeFileSync(root + "/offline.cjs", 'require(' + JSON.stringify(verifier) + ').fetchSafely = async url => ({body: Buffer.from(JSON.stringify(url.includes("catalog") ? {results:[{resource:{id:"1234-abcd",name:"Adoptable dogs"},metadata:{domain:"data.city.gov"}}]} : [{total:3,ids:3,links:2}]))});');
    function run(id, prior) {
      execFileSync(process.execPath, ["--require", "./offline.cjs", worker], { cwd: root,
        env: { GITHUB_REPOSITORY: "fixture/test", GITHUB_SHA: "a".repeat(40), INVENTORY_PRIOR_SHA: "a".repeat(40),
          INVENTORY_PRIOR_CREATED: new Date(now-DAY).toISOString(), INVENTORY_PRIOR_UPLOADED: new Date().toISOString(),
          INVENTORY_PUBLIC_SCOPE: "government-aggregates-v1", GITHUB_RUN_ID: id, INVENTORY_PRIOR_RUN: prior, INVENTORY_PRIOR_ATTEMPT: "1" } });
      return JSON.parse(fs.readFileSync(root + "/inventory-output/report.json"));
    }
    const first = run("1", "");
    assert.equal(first.rescuegroups.status, "permission_required");
    assert.equal(first.independent.catalog.length, 1);
    fs.renameSync(root + "/inventory-output",root + "/inventory-prior");
    const next = run("2", "1");
    assert.equal(next.prior, "restored");
    assert.equal(next.independent.catalog.length, 0);
    fs.renameSync(root + "/inventory-output",root + "/archive");
    const failed = run("3","99");
    assert.equal(failed.prior, "unverified");
    assert.equal(failed.independent.feeds.king.dogs, 3);
    assert.ok(!fs.existsSync(root + "/inventory-output/history.json"));
  } finally { fs.rmSync(root, { recursive: true }); }
});

test("state scenario gaps determine selection order, not the legacy preferred states", () => {
  const c = structuredClone(coverage);
  for (const item of c.nationwide_coverage.state_inventory) {
    item.public_dogs = 1;
    item.scenarios_without_suitable_matches = item.state === "ME" ? 120 : 5;
  }
  c.nationwide_coverage.public_dogs = 50;
  assert.equal(gapOrder(c, now)[0], "ME");
});

test("provider cap counts national requests before attempting a roster", async () => {
  const params = fixture();
  await assert.rejects(rehearse({ ...params, policy: { ...policy, maxRequests: 1 } }), /request_scope/);
  assert.equal(params.calls.filter(([host]) => host === "api.rescuegroups.org").length, 1);
});

test("public CLI refuses implicit scope even with provider variables present", async () => {
  const { execFileSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { tmpdir } = await import("node:os");
  const dir = fs.mkdtempSync(tmpdir() + "/hf-deny-");
  try {
    const worker = fileURLToPath(new URL("./run-inventory-agent.mjs", import.meta.url));
    const verifier = fileURLToPath(new URL("./shelter-logo-validator.cjs", import.meta.url));
    fs.writeFileSync(dir + "/offline.cjs", 'global.fetch = require(' + JSON.stringify(verifier) + ').fetchSafely = () => process.exit(90);');
    for (const scope of ["", "all"]) {
      const result = execFileSync(process.execPath, ["--require", "./offline.cjs", worker], { cwd: dir, encoding: "utf8",
        env: { INVENTORY_PUBLIC_SCOPE: scope, RESCUEGROUPS_API_KEY: "unused", INVENTORY_POLICY: JSON.stringify(policy) } });
      assert.match(result, /disabled/);
      assert.ok(!fs.existsSync(dir + "/inventory-output"));
    }
  } finally { fs.rmSync(dir, { recursive: true }); }
});

test("AI scheduling is independent of roster reconciliation, stale withholding and production monitoring", async () => {
  const yaml = await import("js-yaml");
  const load = name => fs.readFileSync(".github/workflows/" + name + ".yml", "utf8");
  assert.match(load("enrich-dogs-ai"), /vars.AI_ENRICHMENT_ENABLED != 'false'/);
  const sync = load("sync-rescuegroups-dogs");
  const monitor = load("production-monitoring");
  assert.doesNotMatch(sync + monitor, /AI_ENRICHMENT_ENABLED|INVENTORY_REHEARSAL_ENABLED/);
  assert.match(sync, /node sync-rescuegroups-dogs.cjs/);
  assert.match(sync, /node scripts\/generate-dog-sitemap.cjs/);
  assert.match(monitor, /npm run monitor:production/);
  for (const workflow of [sync, monitor]) assert.ok(yaml.load(workflow).on.schedule.length);
  const { isPubliclyVisibleDog } = await import("../src/lib/dogVisibility.js");
  const listing = { source: "rescuegroups", rescuegroups_id: "101", external_id: "101", rescuegroups_org_id: "9",
    ingestion_source_id: "1", ingestion_sources: { source_type: "rescuegroups", external_org_id: "9", enabled: true, publication_eligible: true },
    placement_state: "MI", photo_url: "https://fixture.example/dog.jpg", adoption_url: "https://fixture.example/dog",
    adoptable: true, availability_status: "available", last_checked_at: new Date(now).toISOString() };
  assert.ok(isPubliclyVisibleDog(listing, { now }));
  assert.equal(isPubliclyVisibleDog({ ...listing, adoptable: false }, { now }), false);
  assert.equal(isPubliclyVisibleDog(listing, { now: now + 3 * DAY + 1 }), false);
});

test("equally empty states favor quality and a second state before a second source", () => {
  const organizations = [["1","AL",90],["2","WI",97],["3","WI",99],["4","NY",92]].map(
    ([org_id,state,score]) => ({ org_id, name:"Rescue " + org_id, dog_count:50, score, qualified:true,
      state_basis:"organization_directory", state, rejection_reasons:[] }));
  const grants = Object.fromEntries(organizations.map(o => [o.org_id, { ...grant, placement:o.state }]));
  const { selection } = pick({ organizations, generated_at:new Date(now).toISOString() },
    coverage, grants, history(), x => x, now, [], []);
  assert.deepEqual(selection.selected.map(o => o.org_id), ["3","4"]);
});

test("hosted pages require an exact detail URL and matching organization, animal and primary image", async () => {
  const site = "https://fixture.rescuegroups.org";
  const cdn = "https://cdn.rescuegroups.org";
  const photo = cdn + "/456/pictures/animals/1/123/99.jpg";
  const url = site + "/animals/detail?AnimalID=123";
  const dog = { name:"Scout", rescuegroups_id:"123", rescuegroups_org_id:"456", adoption_url:url,
    photo_url:photo + "?width=500", placement_state:"GA", shelter_website:grant.website };
  const rights = { ...grant, adoptionOrigins:[site], imageOrigins:[cdn] };
  const meta = '<meta property="og:url" content="' + url + '" /><meta property="og:image" content="' + photo + '" />';
  const check = (head, text = "Adopt Scout", row = dog) => verifyListing(row, rights,
    async target => target === row.photo_url ? page(png, "image/png") : page("<head>" + head + "</head>" + text));
  assert.equal(await check(meta), "verified");
  for (const bad of [meta + meta, "<!--" + meta + "-->", "<script>" + meta + "</script>",
    meta.replace("123","1234"), meta.replace("456","457"), meta.replace("99.jpg","98.jpg"),
    meta.replace("fixture.","other."), meta.replace("/123/","/321/")]) {
    assert.equal(await check(bad, "Adopt Scout 123"), "destination");
  }
  for (const text of ["Adopt Scout - pending", "Adopt Scout - coming soon", "Adopt Jay", "Scout", "Scout already adopted"]) {
    assert.equal(await check(meta, text), "destination");
  }
  assert.equal(await check(meta, "Adopt Scout", { ...dog, adoption_url:url + "&AnimalID=456" }), "destination");
  assert.equal(await check(meta, "Adopt Scout", { ...dog, rescuegroups_org_id:"1" }), "destination");
});

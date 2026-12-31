import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import discovery from "./resumable-rescuegroups-discovery.cjs";

const { parseStates, parseOptions, runResumableDiscovery } = discovery;

function animal(id, orgId = "org") {
  return { type: "animals", id: String(id), attributes: {}, relationships: { orgs: { data: [{ type: "orgs", id: String(orgId) }] } } };
}

function response(rows, { count = rows.length, pages = 1, page = 1, pageCount = rows.length } = {}) {
  return { ok: true, status: 200, json: async () => ({ data: rows, included: [], meta: {
    count, pages, pageReturned: page, countReturned: pageCount, limit: 250,
  } }) };
}

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rg-partition-discovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const checkpointPath = path.join(root, "checkpoint.json");
  let clock = Date.parse("2026-12-30T22:00:00Z");
  const run = (args = {}) => runResumableDiscovery({ checkpointPath, states: ["WI", "OH"], apiKey: "fixture-key",
    maxRequests: 20, requestIntervalMs: 0, now: () => clock, authorize: () => {}, readKnown: async () => ({ map: new Map(), duplicateExternalOrgIds: 0 }),
    analyzeFn: async feed => {
      const orgs = new Set(feed.inMemoryPages.flatMap(page => page.data.map(row => row.relationships.orgs.data[0].id)));
      return { national: { scanned: feed.fetchedCount }, organizations: [...orgs].map(org_id => ({ org_id, qualified: true, rejection_reasons: [] })) };
    }, ...options, ...args });
  return { root, checkpointPath, run, advance: n => { clock += n; } };
}

test("state scopes and request budgets are validated without raising the existing cap", () => {
  assert.deepEqual(parseStates(["wi", "OH"]), ["WI", "OH"]);
  assert.throws(() => parseStates(["WI", "WI"]), /invalid_state_scope/);
  assert.throws(() => parseStates(["ZZ"]), /invalid_state_scope/);
  assert.throws(() => parseOptions(["--checkpoint=/tmp/c", "--states=WI", "--max-requests=21"]), /invalid_request_budget/);
  assert.throws(() => parseOptions(["--checkpoint=/tmp/c", "--states=WI", "--output=/tmp/c"]), /report_path_overlaps_checkpoint/);
  assert.throws(() => parseOptions(["--checkpoint=/tmp/c", "--states=WI", "--output=/tmp/c.pages/WI-0001.json"]), /report_path_overlaps_checkpoint/);
  assert.equal(parseOptions(["--checkpoint=/tmp/c", "--states=WI,OH"]).maxRequests, 20);
});

test("request-budget interruption checkpoints the exact page and resumes without replaying completed pages", async t => {
  const f = fixture(t);
  let calls = [];
  const first = await f.run({ maxRequests: 1, fetchImpl: async (url, init) => {
    calls.push(url.searchParams.get("page"));
    assert.equal(url.origin, "https://api.rescuegroups.org");
    assert.equal(url.searchParams.get("limit"), "250");
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body).data.filters, [{ fieldName: "orgs.state", operation: "equals", criteria: "WI" }]);
    return response(Array.from({ length: 250 }, (_, i) => animal(i + 1, "wi-org")), { count: 251, pages: 2, page: 1, pageCount: 250 });
  } });
  assert.equal(first.status, "partial");
  assert.equal(first.reason, "request_budget_reached");
  assert.equal(first.next_partition, "WI");
  const checkpoint = JSON.parse(fs.readFileSync(f.checkpointPath));
  assert.equal(checkpoint.partitions.WI.next_page, 2);
  assert.equal(checkpoint.partitions.WI.status, "in_progress");
  assert.deepEqual(calls, ["1"]);
  assert.equal(fs.statSync(f.checkpointPath).mode & 0o777, 0o600);
  let nextCalls = 0;
  const resumed = await f.run({ maxRequests: 2, fetchImpl: async url => {
    nextCalls += 1;
    const state = JSON.parse(url.searchParams.get("page"));
    if (nextCalls === 1) {
      assert.equal(state, 2);
      return response([animal(251, "wi-org")], { count: 251, pages: 2, page: 2, pageCount: 1 });
    }
    assert.equal(state, 1);
    return response([animal("oh-1", "oh-org")]);
  } });
  assert.equal(resumed.status, "complete");
  assert.deepEqual(resumed.complete_states, ["WI", "OH"]);
  assert.equal(nextCalls, 2);
  assert.equal(resumed.report.national.scanned, 252);
});

test("a failed request preserves the current cursor and the next run resumes it", async t => {
  const f = fixture(t);
  let calls = 0;
  const failed = await f.run({ fetchImpl: async () => { calls += 1; throw new Error("network failure"); } });
  assert.equal(failed.status, "partial");
  assert.equal(failed.reason, "request_failed");
  assert.equal(JSON.parse(fs.readFileSync(f.checkpointPath)).partitions.WI.next_page, 1);
  const resumed = await f.run({ fetchImpl: async () => { calls += 1; return response([animal("wi", "wi-org")]); } });
  assert.equal(calls, 3);
  assert.equal(resumed.complete_states[0], "WI");
});

test("provider's zero-count pages-zero shape completes an empty state partition", async t => {
  const f = fixture(t);
  const empty = await f.run({ maxRequests: 1, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ meta: {
    count: 0, pages: 0, pageReturned: 1, countReturned: 0, limit: 250,
  }, included: [] }) }) });
  assert.equal(empty.status, "partial");
  const checkpoint = JSON.parse(fs.readFileSync(f.checkpointPath));
  assert.equal(checkpoint.partitions.WI.status, "complete");
  assert.equal(checkpoint.partitions.WI.advertised_count, 0);
  assert.equal(checkpoint.partitions.OH.status, "pending");
});

test("partial, inconsistent, and duplicate pages never advance the checkpoint", async t => {
  const f = fixture(t);
  const partial = await f.run({ fetchImpl: async () => response([animal("one")], { count: 2, pages: 1, page: 1, pageCount: 1 }) });
  assert.equal(partial.reason, "partial_or_inconsistent_page");
  assert.equal(JSON.parse(fs.readFileSync(f.checkpointPath)).partitions.WI.next_page, 1);
  const duplicate = await f.run({ fetchImpl: async () => response([animal("same"), animal("same")]) });
  assert.equal(duplicate.reason, "duplicate_animal_id_within_partition");
  assert.equal(JSON.parse(fs.readFileSync(f.checkpointPath)).partitions.WI.next_page, 1);
});

test("cross-partition duplicate animal IDs withhold affected candidate organizations", async t => {
  const f = fixture(t);
  let n = 0;
  const result = await f.run({ fetchImpl: async url => {
    n += 1;
    return n === 1 ? response([animal("shared", "org-wi")]) : response([animal("shared", "org-oh")]);
  } });
  assert.equal(result.status, "complete");
  assert.deepEqual(result.duplicate_animal_ids, ["shared"]);
  assert.deepEqual(result.report.organizations.map(row => row.qualified), [false, false]);
  assert.ok(result.report.organizations.every(row => row.rejection_reasons.includes("cross_partition_duplicate_animal_id")));
});

test("every failed request consumes the run budget and authorization is checked before transport", async t => {
  const f = fixture(t);
  let calls = 0;
  const run = await f.run({ maxRequests: 1, fetchImpl: async () => { calls += 1; throw Error("down"); } });
  assert.equal(run.requests, 1);
  assert.equal(calls, 1);
  let sent = false;
  await assert.rejects(f.run({ authorize: () => { throw Error("authorization revoked"); }, fetchImpl: async () => { sent = true; return response([]); } }), /authorization revoked/);
  assert.equal(sent, false);
});

test("checkpoint scope changes fail closed", async t => {
  const f = fixture(t);
  await f.run({ fetchImpl: async () => response([animal("wi", "wi-org")]) });
  await assert.rejects(runResumableDiscovery({ checkpointPath: f.checkpointPath, states: ["OH", "WI"], apiKey: "fixture-key",
    authorize: () => {}, readKnown: async () => ({ map: new Map() }), fetchImpl: async () => response([]) }), /checkpoint_scope_or_version_mismatch/);
});

test("checkpoint page paths cannot point outside the private checkpoint directory", async t => {
  const f = fixture(t);
  await f.run({ maxRequests: 1, fetchImpl: async () => response([animal("wi", "wi-org")]) });
  const state = JSON.parse(fs.readFileSync(f.checkpointPath));
  state.partitions.WI.page_files[0] = "/etc/passwd";
  fs.writeFileSync(f.checkpointPath, JSON.stringify(state), { mode: 0o600 });
  await assert.rejects(f.run({ fetchImpl: async () => response([]) }), /checkpoint_page_path_invalid/);
});

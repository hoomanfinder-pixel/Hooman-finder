import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
  IncompleteRosterError,
  fetchCompleteRescueGroupsRoster,
  planStaleDogs,
  reconcileCompleteRoster,
} = require("../../scripts/rescuegroups-roster.cjs");

const API_URL = "https://api.rescuegroups.org/v5/public/animals/search/available";
const ORG_ID = "6172";

function animal(id, orgId = ORG_ID, name = `Dog ${id}`) {
  return {
    id: String(id),
    attributes: { name },
    relationships: { orgs: { data: [{ type: "orgs", id: String(orgId) }] } },
  };
}

function pageJson({ ids = [], page = 1, count = ids.length, pages, limit = 100, orgId = ORG_ID }) {
  return {
    data: ids.map((id) => animal(id, orgId)),
    included: [],
    meta: {
      count,
      countReturned: ids.length,
      pageReturned: page,
      limit,
      pages: pages ?? (count === 0 ? 0 : Math.ceil(count / limit)),
    },
  };
}

function response(json, { ok = true, status = 200, jsonError = null, headers = {} } = {}) {
  return {
    ok,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] || null },
    json: async () => {
      if (jsonError) throw jsonError;
      return json;
    },
    text: async () => JSON.stringify(json),
  };
}

function fetchRoster(fetchImpl, overrides = {}) {
  return fetchCompleteRescueGroupsRoster({
    apiUrl: API_URL,
    apiKey: "test-key",
    orgId: ORG_ID,
    buildRequestBody: () => ({ data: { filters: [] } }),
    fetchImpl,
    timeoutMs: 1000,
    sleep: async () => {},
    logger: { warn() {} },
    ...overrides,
  });
}

test("multi-page roster uses URL pagination and reconciles every unique ID", async () => {
  const requestedUrls = [];
  const roster = await fetchRoster(async (url) => {
    requestedUrls.push(url);
    const page = Number(new URL(url).searchParams.get("page"));
    return response(
      page === 1
        ? pageJson({ ids: ["1", "2"], page: 1, count: 3, pages: 2, limit: 2 })
        : pageJson({ ids: ["3"], page: 2, count: 3, pages: 2, limit: 2 })
    );
  }, { pageLimit: 2 });

  assert.deepEqual([...roster.authoritativeIds], ["1", "2", "3"]);
  assert.deepEqual(
    requestedUrls.map((url) => new URL(url).search),
    ["?limit=2&page=1", "?limit=2&page=2"]
  );
});

test("fetch failure and invalid JSON abort completeness", async () => {
  await assert.rejects(fetchRoster(async () => { throw new TypeError("fetch failed"); }, {
    maxAttempts: 2,
    retryDelayMs: 0,
    sleep: async () => {},
    logger: { warn() {} },
  }), /fetch failed/);
  await assert.rejects(
    fetchRoster(async () => response(null, { jsonError: new SyntaxError("bad json") }), { maxAttempts: 1 }),
    IncompleteRosterError
  );
});

test("complete-roster path retries 429 and transient network failures with bounded backoff", async () => {
  let calls = 0;
  const waits = [];
  const roster = await fetchRoster(async () => {
    calls += 1;
    if (calls === 1) return response({ error: "busy" }, { ok: false, status: 429 });
    if (calls === 2) throw new TypeError("temporary network failure");
    return response(pageJson({ ids: ["1"] }));
  }, {
    maxAttempts: 3,
    retryDelayMs: 25,
    sleep: async (ms) => waits.push(ms),
    logger: { warn() {} },
  });

  assert.equal(roster.complete, true);
  assert.equal(calls, 3);
  assert.deepEqual(waits, [25, 50]);
});

test("Retry-After seconds and HTTP-date are honored within the bounded window", async () => {
  let calls = 0;
  const waits = [];
  const roster = await fetchRoster(async () => {
    calls += 1;
    if (calls === 1) return response({}, { ok: false, status: 429, headers: { "retry-after": "3" } });
    return response(pageJson({ ids: ["1"] }));
  }, { sleep: async (ms) => waits.push(ms), logger: { warn() {} } });
  assert.equal(roster.complete, true);
  assert.deepEqual(waits, [3000]);

  const { parseRetryAfter } = require("../../scripts/rescuegroups-roster.cjs");
  assert.equal(parseRetryAfter("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("Wed, 21 Oct 2015 07:27:00 GMT")), 60_000);
  assert.equal(parseRetryAfter("not a date"), null);
});

test("transient malformed JSON and incomplete envelopes retry before roster validation", async () => {
  let calls = 0;
  const roster = await fetchRoster(async () => {
    calls += 1;
    if (calls === 1) return response(null, { jsonError: new SyntaxError("private body text") });
    if (calls === 2) return response({ error: "temporary envelope" });
    return response(pageJson({ ids: ["1"] }));
  }, { retryDelayMs: 0, sleep: async () => {}, logger: { warn() {} } });
  assert.equal(calls, 3);
  assert.equal(roster.complete, true);
});

test("oversized Retry-After fails safely without retrying early or exposing body text", async () => {
  let calls = 0;
  const warnings = [];
  await assert.rejects(fetchRoster(async () => {
    calls += 1;
    return response({ private: "body" }, { ok: false, status: 503, headers: { "retry-after": "120" } });
  }, { sleep: async () => {}, logger: { warn: (line) => warnings.push(line) } }), /Retry-After exceeds/);
  assert.equal(calls, 1);
  assert.doesNotMatch(warnings.join("\n"), /private|body/);
});

test("exhausted retries never reach stale marking", async () => {
  let staleCalls = 0;
  await assert.rejects(reconcileCompleteRoster({
    source: { name: "Retry Source" },
    fetchRoster: () => fetchRoster(
      async () => response({ error: "down" }, { ok: false, status: 503 }),
      { maxAttempts: 2, retryDelayMs: 0, sleep: async () => {}, logger: { warn() {} } }
    ),
    mapRoster: async () => ({ rows: [] }),
    upsert: async () => ({ failed: 0 }),
    markUnavailable: async () => { staleCalls += 1; },
  }), /503/);
  assert.equal(staleCalls, 0);
});

test("missing or invalid metadata aborts completeness", async () => {
  await assert.rejects(fetchRoster(async () => response({ data: [animal("1")] }), { maxAttempts: 1 }), /metadata/);
  await assert.rejects(
    fetchRoster(async () => response(pageJson({ ids: ["1"], count: 2, pages: 1 }))),
    /pages|unique animals/
  );
});

test("partial pagination, repeated pages, and pageReturned mismatch abort completeness", async () => {
  await assert.rejects(
    fetchRoster(async (url) => {
      const page = Number(new URL(url).searchParams.get("page"));
      if (page === 2) throw new TypeError("page two failed");
      return response(pageJson({ ids: ["1"], page: 1, count: 2, pages: 2, limit: 1 }));
    }, { pageLimit: 1, maxAttempts: 1 }),
    /page two failed/
  );

  await assert.rejects(
    fetchRoster(async (url) => {
      const page = Number(new URL(url).searchParams.get("page"));
      return response(pageJson({ ids: ["1"], page, count: 2, pages: 2, limit: 1 }));
    }, { pageLimit: 1 }),
    /repeated animal/
  );

  await assert.rejects(
    fetchRoster(async () => response(pageJson({ ids: ["1"], page: 2 }))),
    /when page 1 was requested/
  );
});

test("organization mismatch, meta.count mismatch, and MAX_PAGES exhaustion abort completeness", async () => {
  await assert.rejects(
    fetchRoster(async () => response(pageJson({ ids: ["1"], orgId: "wrong" }))),
    /did not identify requested organization/
  );
  await assert.rejects(
    fetchRoster(async () => response({
      ...pageJson({ ids: ["1"] }),
      meta: { count: 2, countReturned: 1, pageReturned: 1, limit: 100, pages: 1 },
    })),
    /pages|unique animals/
  );
  await assert.rejects(
    fetchRoster(
      async () => response(pageJson({ ids: ["1"], count: 2, pages: 2, limit: 1 })),
      { pageLimit: 1, maxPages: 1 }
    ),
    /exceeding the configured 1/
  );
});

test("zero roster is complete but quarantined from stale marking by default", async () => {
  const roster = await fetchRoster(async () => response(pageJson({ ids: [], count: 0, pages: 0 })));
  assert.equal(roster.complete, true);
  assert.equal(roster.staleMarkingAllowed, false);
  assert.match(roster.quarantineReason, /Zero-result roster/);
});

test("metadata-only zero responses preserve empty-roster quarantine and allow later recovery", async () => {
  const { meta } = pageJson({});
  const writes = [];
  const reconcile = (payload) => reconcileCompleteRoster({
    source: { name: "Managed rescue" },
    fetchRoster: () => fetchRoster(async () => response(payload)),
    mapRoster: async (roster) => ({ rows: roster.animals }),
    upsert: async (rows) => {
      if (rows.length) writes.push(rows.map((row) => row.id));
      return { failed: 0 };
    },
    markUnavailable: async (_source, ids) => { writes.push(ids); },
  });
  const empty = await reconcile({ meta });
  assert.equal(empty.roster.complete, true);
  assert.equal(empty.staleResult.skipped, true);
  assert.deepEqual(writes, []);
  const recovered = await reconcile(pageJson({ ids: ["1"] }));
  assert.equal(recovered.roster.staleMarkingAllowed, true);
  assert.deepEqual(writes, [["1"], ["1"]]);
});

test("a retry that returns zero metadata does not authorize stale marking", async () => {
  let attempts = 0;
  const { meta } = pageJson({});
  const roster = await fetchRoster(async () => {
    attempts += 1;
    if (attempts === 1) return response({ meta }, { ok: false, status: 503 });
    return response({ meta });
  }, { sleep: async () => {}, logger: { warn() {} } });
  assert.equal(attempts, 2);
  assert.equal(roster.staleMarkingAllowed, false);
});

test("omitted data requires exact zero metadata and excludes error documents", async () => {
  const { meta } = pageJson({});
  for (const payload of [
    { data: null, meta },
    { meta, errors: [{ status: 404 }] },
    ...Object.entries({
      count: 1, countReturned: 1, pageReturned: 2, limit: 0, pages: 1,
    }).map(([key, value]) => ({ meta: { ...meta, [key]: value } })),
    { meta: { ...meta, countReturned: null } },
    { meta: { ...meta, count: undefined } },
  ]) {
    await assert.rejects(fetchRoster(async () => response(payload)), IncompleteRosterError);
  }
});

test("an explicit empty array cannot authorize stale marking with coerced zero metadata", async () => {
  const payload = pageJson({});
  for (const value of [null, false, "", []]) {
    await assert.rejects(
      fetchRoster(async () => response({ ...payload, meta: { ...payload.meta, count: value } }), {
        allowVerifiedEmptyRoster: true,
      }),
      /Invalid RescueGroups metadata count/
    );
  }
});

test("a later metadata-only page cannot turn partial pagination into an empty roster", async () => {
  await assert.rejects(fetchRoster(async (url) => {
    if (new URL(url).searchParams.get("page") === "1") {
      return response(pageJson({ ids: ["1"], count: 2, limit: 1 }));
    }
    return response({ meta: pageJson({ page: 2, limit: 1 }).meta });
  }, { pageLimit: 1 }), IncompleteRosterError);
});

test("an animal with no organization relationship cannot be treated as verified", async () => {
  const payload = pageJson({ ids: ["1"] });
  delete payload.data[0].relationships;
  await assert.rejects(fetchRoster(async () => response(payload)), /did not identify requested organization/);
});

test("removed dogs stale, present dogs remain, and cross-org rows are isolated", () => {
  const existing = [
    { id: "db-1", rescuegroups_id: "1", rescuegroups_org_id: ORG_ID, adoptable: true },
    { id: "db-2", rescuegroups_id: "2", rescuegroups_org_id: ORG_ID, adoptable: true },
    { id: "db-3", rescuegroups_id: "3", rescuegroups_org_id: "other", adoptable: true },
  ];
  assert.deepEqual(planStaleDogs(existing, ORG_ID, new Set(["1"])).map((dog) => dog.id), ["db-2"]);
});

test("complete reconciliation marks removed dog unavailable and leaves present dog available", async () => {
  const existing = [
    { id: "present", rescuegroups_id: "1", rescuegroups_org_id: ORG_ID, adoptable: true, availability_status: "available" },
    { id: "removed", rescuegroups_id: "2", rescuegroups_org_id: ORG_ID, adoptable: true, availability_status: "available" },
  ];
  await reconcileCompleteRoster({
    source: { name: "Test Source", rescueGroupsOrgId: ORG_ID },
    fetchRoster: async () => ({
      complete: true,
      staleMarkingAllowed: true,
      authoritativeIds: new Set(["1"]),
    }),
    mapRoster: async () => ({ rows: [{ rescuegroups_id: "1", adoptable: true }] }),
    upsert: async () => ({ updated: 1, failed: 0 }),
    markUnavailable: async (_source, ids) => {
      for (const dog of planStaleDogs(existing, ORG_ID, ids)) {
        dog.adoptable = false;
        dog.availability_status = "unavailable";
      }
    },
  });
  assert.equal(existing[0].adoptable, true);
  assert.equal(existing[0].availability_status, "available");
  assert.equal(existing[1].adoptable, false);
  assert.equal(existing[1].availability_status, "unavailable");
});

test("legacy source=null rows participate only with matching stable organization and animal IDs", () => {
  const existing = [
    { id: "legacy", source: null, rescuegroups_id: "9", rescuegroups_org_id: ORG_ID, adoptable: true },
    { id: "unsafe", source: null, rescuegroups_id: null, rescuegroups_org_id: ORG_ID, adoptable: true },
  ];
  assert.deepEqual(planStaleDogs(existing, ORG_ID, []).map((dog) => dog.id), ["legacy"]);
});

test("upsert failure prevents stale marking", async () => {
  let staleCalls = 0;
  await assert.rejects(
    reconcileCompleteRoster({
      source: { name: "Test Source" },
      fetchRoster: async () => ({
        complete: true,
        staleMarkingAllowed: true,
        authoritativeIds: new Set(["1"]),
      }),
      mapRoster: async () => ({ rows: [{ rescuegroups_id: "1" }] }),
      upsert: async () => ({ failed: 1 }),
      markUnavailable: async () => { staleCalls += 1; },
    }),
    /stale marking aborted/
  );
  assert.equal(staleCalls, 0);
});

test("returned but publication-filtered dog still counts as authoritatively seen", async () => {
  let seenIds = [];
  await reconcileCompleteRoster({
    source: { name: "Test Source" },
    fetchRoster: async () => ({
      complete: true,
      staleMarkingAllowed: true,
      authoritativeIds: new Set(["filtered-dog"]),
    }),
    mapRoster: async () => ({ rows: [], filtered: [{ id: "filtered-dog", reason: "missing photo" }] }),
    upsert: async () => ({ inserted: 0, updated: 0, filtered: 1, failed: 0 }),
    markUnavailable: async (_source, ids) => { seenIds = ids; },
  });
  assert.deepEqual(seenIds, ["filtered-dog"]);
});

test("reappearing unavailable dog is restored by a successful upsert", async () => {
  const dog = { rescuegroups_id: "1", adoptable: false, availability_status: "unavailable" };
  await reconcileCompleteRoster({
    source: { name: "Test Source" },
    fetchRoster: async () => ({
      complete: true,
      staleMarkingAllowed: true,
      authoritativeIds: new Set(["1"]),
    }),
    mapRoster: async () => ({ rows: [{ rescuegroups_id: "1", adoptable: true, availability_status: "available" }] }),
    upsert: async (rows) => {
      Object.assign(dog, rows[0]);
      return { updated: 1, failed: 0 };
    },
    markUnavailable: async () => ({ staleMarked: 0 }),
  });
  assert.equal(dog.adoptable, true);
  assert.equal(dog.availability_status, "available");
});

test("quarantined zero roster never calls stale marking", async () => {
  let staleCalls = 0;
  await reconcileCompleteRoster({
    source: { name: "Empty Source" },
    fetchRoster: async () => ({
      complete: true,
      staleMarkingAllowed: false,
      quarantineReason: "unverified zero",
      authoritativeIds: new Set(),
    }),
    mapRoster: async () => ({ rows: [] }),
    upsert: async () => ({ failed: 0 }),
    markUnavailable: async () => { staleCalls += 1; },
  });
  assert.equal(staleCalls, 0);
});

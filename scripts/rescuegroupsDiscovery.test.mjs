import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const discovery = require("./discover-rescuegroups-pilot.cjs");

function response({ status = 200, json, retryAfter = null, jsonError = false } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => name.toLowerCase() === "retry-after" ? retryAfter : null },
    async json() { if (jsonError) throw new Error("malformed body should not escape"); return json; },
  };
}

function validPage({ count = 1, pages = 1, data = [{ type: "animals", id: "synthetic-animal" }] } = {}) {
  return { meta: { count, pages }, data, included: [] };
}

// Test-only synthetic authorization input. It is passed directly to mocked
// functions; it is never installed in the process environment or used for live calls.
function syntheticAuthorization(now = Date.now()) {
  return {
    RG_RESCUEGROUPS_AUTHORIZATION_STATUS: "verified",
    RG_RESCUEGROUPS_AUTHORIZATION_ID: "SYNTHETIC-TEST-FIXTURE",
    RG_RESCUEGROUPS_AUTHORIZATION_ISSUED_AT: new Date(now - 1000).toISOString(),
    RG_RESCUEGROUPS_AUTHORIZATION_EXPIRES_AT: new Date(now + 60_000).toISOString(),
    RG_RESCUEGROUPS_AUTHORIZED_ACTIONS: "discovery",
    RG_RESCUEGROUPS_AUTHORIZED_ORG_IDS: "*",
  };
}

test("parses bounded request and runtime configuration, including zero retries", () => {
  assert.deepEqual(discovery.parseOptions({
    RG_DISCOVERY_MAX_REQUESTS: "4",
    RG_DISCOVERY_MAX_RUNTIME_MS: "30000",
    RG_DISCOVERY_MAX_RETRIES: "0",
  }), {
    maxRequests: 4,
    maxRuntimeMs: 30000,
    maxRetries: 0,
    timeoutMs: 20000,
    maxRetryAfterMs: 60000,
    requestIntervalMs: 500,
  });
  assert.throws(() => discovery.parseOptions({ RG_DISCOVERY_MAX_REQUESTS: "501" }), /RG_DISCOVERY_MAX_REQUESTS/);
});

test("missing discovery authorization stops before even a mocked RescueGroups request", async () => {
  let calls = 0;
  await assert.rejects(discovery.runDiscovery({
    apiKey: "synthetic-only",
    env: {},
    fetchImpl: async () => { calls += 1; return response({ json: validPage() }); },
    config: { maxRequests: 1, maxRuntimeMs: 1000, maxRetries: 0, timeoutMs: 100, maxRetryAfterMs: 100, requestIntervalMs: 0 },
  }), /rescuegroups_authorization_missing_expired_or_unverified/);
  assert.equal(calls, 0);
});

test("honors numeric and HTTP-date Retry-After values", () => {
  assert.equal(discovery.retryAfterMs("2"), 2000);
  assert.equal(discovery.retryAfterMs("not-a-date"), null);
  assert.equal(discovery.retryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("Wed, 21 Oct 2015 07:27:58 GMT")), 2000);
});

test("retries a transient 429 and honors Retry-After within the bounded budget", async () => {
  let calls = 0;
  const waits = [];
  let clock = 1000;
  const client = discovery.createFeedClient({
    apiKey: "synthetic-secret",
    config: { maxRequests: 2, maxRuntimeMs: 10000, maxRetries: 1, timeoutMs: 1000, maxRetryAfterMs: 3000 },
    now: () => clock,
    sleep: async (ms) => { waits.push(ms); clock += ms; },
    fetchImpl: async () => (++calls === 1 ? response({ status: 429, retryAfter: "2" }) : response({ json: validPage() })),
  });
  const feed = await client.fetchNationalFeed();
  assert.equal(calls, 2);
  assert.equal(feed.requests, 2);
  assert.equal(feed.retries, 1);
  assert.deepEqual(waits, [2000]);
  fs.rmSync(feed.snapshotDir, { recursive: true, force: true });
});

test("does not retry earlier than an oversized Retry-After and reports unverified", async () => {
  let calls = 0;
  const client = discovery.createFeedClient({
    apiKey: "synthetic-secret",
    config: { maxRequests: 3, maxRuntimeMs: 10000, maxRetries: 2, timeoutMs: 1000, maxRetryAfterMs: 1000 },
    sleep: async () => assert.fail("must not retry before Retry-After"),
    fetchImpl: async () => { calls += 1; return response({ status: 429, retryAfter: "5" }); },
  });
  await assert.rejects(client.fetchNationalFeed(), (error) => {
    assert.equal(error.code, "retry_after_exceeds_wait_limit");
    assert.equal(discovery.sanitizeError(error).outcome, "unverified");
    return true;
  });
  assert.equal(calls, 1);
});

test("retries transient malformed JSON and incomplete envelopes, then succeeds", async () => {
  for (const first of [response({ jsonError: true }), response({ json: { data: [] } })]) {
    let calls = 0;
    const client = discovery.createFeedClient({
      apiKey: "synthetic-secret",
      config: { maxRequests: 2, maxRuntimeMs: 10000, maxRetries: 1, timeoutMs: 1000, maxRetryAfterMs: 1000 },
      sleep: async () => {},
      fetchImpl: async () => (++calls === 1 ? first : response({ json: validPage() })),
    });
    const feed = await client.fetchNationalFeed();
    assert.equal(feed.fetchedCount, 1);
    assert.equal(feed.retries, 1);
    fs.rmSync(feed.snapshotDir, { recursive: true, force: true });
  }
});

test("retries transient server errors but does not retry permanent client errors", async () => {
  let serverCalls = 0;
  const retrying = discovery.createFeedClient({
    apiKey: "synthetic-secret",
    config: { maxRequests: 2, maxRuntimeMs: 10000, maxRetries: 1, timeoutMs: 1000, maxRetryAfterMs: 1000 },
    sleep: async () => {},
    fetchImpl: async () => (++serverCalls === 1 ? response({ status: 503 }) : response({ json: validPage() })),
  });
  const feed = await retrying.fetchNationalFeed();
  assert.equal(serverCalls, 2);
  fs.rmSync(feed.snapshotDir, { recursive: true, force: true });

  let clientCalls = 0;
  const permanent = discovery.createFeedClient({
    apiKey: "synthetic-secret",
    config: { maxRequests: 2, maxRuntimeMs: 10000, maxRetries: 1, timeoutMs: 1000, maxRetryAfterMs: 1000 },
    fetchImpl: async () => { clientCalls += 1; return response({ status: 403 }); },
  });
  await assert.rejects(permanent.fetchNationalFeed(), (error) => error.code === "http_failure");
  assert.equal(clientCalls, 1);
});

test("enforces total request limit and cleans temporary snapshots on failure", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rg-discovery-test-"));
  const client = discovery.createFeedClient({
    apiKey: "synthetic-secret",
    tempRoot,
    config: { maxRequests: 1, maxRuntimeMs: 10000, maxRetries: 0, timeoutMs: 1000, maxRetryAfterMs: 1000 },
    fetchImpl: async () => response({ json: validPage({ count: 2, pages: 2 }) }),
  });
  await assert.rejects(client.fetchNationalFeed(), (error) => error.code === "request_limit");
  assert.deepEqual(fs.readdirSync(tempRoot), []);
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test("cleans raw temporary pages after complete and failed qualification", async () => {
  for (const shouldFail of [false, true]) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rg-discovery-cleanup-"));
    if (shouldFail) {
      await assert.rejects(discovery.runDiscovery({
        env: syntheticAuthorization(),
        apiKey: "synthetic-secret",
        tempRoot,
        config: { maxRequests: 1, maxRuntimeMs: 10000, maxRetries: 0, timeoutMs: 1000, maxRetryAfterMs: 1000 },
        fetchImpl: async () => response({ json: validPage() }),
        readKnownSources: async () => { throw new Error("synthetic registry failure"); },
        analyzeFn: async () => ({ }),
      }));
    } else {
      const result = await discovery.runDiscovery({
        env: syntheticAuthorization(),
        apiKey: "synthetic-secret",
        tempRoot,
        config: { maxRequests: 1, maxRuntimeMs: 10000, maxRetries: 0, timeoutMs: 1000, maxRetryAfterMs: 1000 },
        fetchImpl: async () => response({ json: validPage() }),
        readKnownSources: async () => ({ map: new Map(), duplicateExternalOrgIds: 0 }),
        analyzeFn: async () => ({ national: { valid_us_dogs: 1 }, states: [] }),
      });
      assert.equal(result.status, "complete");
    }
    assert.deepEqual(fs.readdirSync(tempRoot), []);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("runtime limit covers qualification and still removes temporary raw pages", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rg-discovery-runtime-"));
  await assert.rejects(discovery.runDiscovery({
    env: syntheticAuthorization(),
    apiKey: "synthetic-secret",
    tempRoot,
    config: { maxRequests: 1, maxRuntimeMs: 1, maxRetries: 0, timeoutMs: 1, maxRetryAfterMs: 1 },
    fetchImpl: async () => response({ json: validPage() }),
    readKnownSources: async () => ({ map: new Map(), duplicateExternalOrgIds: 0 }),
    analyzeFn: async () => {
      const until = Date.now() + 5;
      while (Date.now() < until) { /* deterministic local runtime-limit fixture */ }
      return { };
    },
  }), (error) => error.code === "runtime_limit");
  assert.deepEqual(fs.readdirSync(tempRoot), []);
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test("valid empty inventory differs from an incomplete or failed discovery", async () => {
  const result = await discovery.runDiscovery({
    env: syntheticAuthorization(),
    apiKey: "synthetic-secret",
    config: { maxRequests: 1, maxRuntimeMs: 10000, maxRetries: 0, timeoutMs: 1000, maxRetryAfterMs: 1000 },
    fetchImpl: async () => response({ json: validPage({ count: 0, data: [] }) }),
    readKnownSources: async () => ({ map: new Map(), duplicateExternalOrgIds: 0 }),
    analyzeFn: async () => ({ national: { valid_us_dogs: 0 }, states: [] }),
  });
  assert.equal(result.report.national.valid_us_dogs, 0);
  assert.equal(result.report.discovery.status, "complete");

  await assert.rejects(discovery.runDiscovery({
    env: syntheticAuthorization(),
    apiKey: "synthetic-secret",
    config: { maxRequests: 1, maxRuntimeMs: 10000, maxRetries: 0, timeoutMs: 1000, maxRetryAfterMs: 1000 },
    fetchImpl: async () => response({ json: { meta: { pages: 1, count: 4 }, data: [] } }),
    readKnownSources: async () => ({ map: new Map(), duplicateExternalOrgIds: 0 }),
  }), (error) => error.code === "incomplete_snapshot");

  await assert.rejects(discovery.runDiscovery({
    env: syntheticAuthorization(),
    apiKey: "synthetic-secret",
    config: { maxRequests: 1, maxRuntimeMs: 10000, maxRetries: 0, timeoutMs: 1000, maxRetryAfterMs: 1000 },
    fetchImpl: async () => response({ status: 503 }),
    readKnownSources: async () => ({ map: new Map(), duplicateExternalOrgIds: 0 }),
  }));
});

test("analysis reports aggregate duplicate counts and separates directory geography from dog placement", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rg-discovery-aggregate-"));
  const snapshotDir = fs.mkdtempSync(path.join(tempRoot, "snapshot-"));
  const animal = (orgId) => ({
    type: "animals", id: "synthetic-shared-animal-id",
    attributes: { name: "Synthetic Dog", description: "Synthetic source biography", url: "https://example.org/adopt/synthetic-dog", photo: "https://example.org/dog.jpg" },
    relationships: { orgs: { data: { type: "orgs", id: orgId } } },
  });
  const page = {
    meta: { count: 2, pages: 1 },
    data: [animal("org-a"), animal("org-b")],
    included: [
      { type: "orgs", id: "org-a", attributes: { name: "Synthetic Rescue A", state: "GA", city: "Atlanta", website: "https://example.org/a" } },
      { type: "orgs", id: "org-b", attributes: { name: "Synthetic Rescue B", state: "AL", city: "Mobile", website: "https://example.org/b" } },
    ],
  };
  fs.writeFileSync(path.join(snapshotDir, "0001.json"), JSON.stringify(page));
  const report = await discovery.analyze({ snapshotDir, pages: 1, fetchedCount: 2 }, { map: new Map(), duplicateExternalOrgIds: 0 }, { referenceTime: "2026-11-29T00:00:00Z" });
  assert.equal(report.national.duplicate_animal_rows, 1);
  assert.equal(report.organizations.length, 2);
  assert.ok(report.organizations.every((row) => row.duplicate_animal_count === 1 && !row.qualified));
  assert.equal(report.organizations.find((row) => row.state === "GA").state_basis, "organization_directory");
  assert.equal(report.organizations.find((row) => row.state === "GA").organization_directory_location_coverage_pct, 100);
  assert.equal(report.organizations.find((row) => row.state === "GA").explicit_animal_placement_fields_pct, 0);
  const output = JSON.stringify(report);
  assert.doesNotMatch(output, /synthetic-shared-animal-id|Synthetic source biography|photo_url/);
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test("discovery uses only registry reads and selection/reporting do not activate sources", () => {
  const source = fs.readFileSync(new URL("./discover-rescuegroups-pilot.cjs", import.meta.url), "utf8");
  assert.match(source, /\.from\("ingestion_sources"\)[\s\S]*?\.select\(/);
  assert.doesNotMatch(source, /\.insert\(|\.upsert\(|\.update\(|\.delete\(/);
  const estimate = discovery.estimateEnrichment(205);
  assert.equal(estimate.processing_days_at_existing_cap, 3);
  assert.equal(estimate.estimated_cost_usd, 0.236775);
});

test("discovery aggregate output cannot be directed into the public repository", () => {
  assert.throws(() => discovery.assertPrivateOutput("reports/discovery-private.json", process.cwd()), /public repository/);
});

test("importing discovery and selector modules has no network side effects", () => {
  let calls = 0;
  const originalFetch = global.fetch;
  global.fetch = async () => { calls += 1; throw new Error("unexpected network request"); };
  try {
    for (const filename of ["./discover-rescuegroups-pilot.cjs", "./select-rescuegroups-pilot.cjs"]) {
      const resolved = require.resolve(filename);
      delete require.cache[resolved];
      require(filename);
    }
  } finally {
    global.fetch = originalFetch;
  }
  assert.equal(calls, 0);
});

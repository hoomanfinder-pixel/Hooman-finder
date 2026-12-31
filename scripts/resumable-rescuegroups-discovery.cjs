// Read-only state-partitioned RescueGroups discovery with atomic private checkpoints.
// A run makes at most 20 API requests, including failed attempts. It never writes to Supabase.

require("dotenv").config({ path: ".env.local" });

const fs = require("fs");
const path = require("path");
const { analyze, assertPrivateOutput, knownSources } = require("./discover-rescuegroups-pilot.cjs");
const { verifyRescueGroupsAuthorization } = require("./dry-run-rescuegroups-pilot.cjs");

const ENDPOINT = "https://api.rescuegroups.org/v5/public/animals/search/available/dogs/";
const PAGE_SIZE = 250;
const VERSION = 1;
const MAX_REQUESTS = 20;
const STATE_CODES = new Set([
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "FL", "GA", "HI", "ID", "IL", "IN", "IA",
  "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH",
  "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX",
  "UT", "VT", "VA", "WA", "WV", "WI", "WY", "DC",
]);

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function parseStates(value) {
  if (!Array.isArray(value) || !value.length || value.length > 51) fail("invalid_state_scope");
  const states = value.map((state) => String(state).trim().toUpperCase());
  if (states.some((state) => !STATE_CODES.has(state)) || new Set(states).size !== states.length) fail("invalid_state_scope");
  return states;
}

function parseOptions(argv) {
  const values = {};
  for (const arg of argv) {
    const match = arg.match(/^--(checkpoint|output|states|max-requests|policy)=(.+)$/);
    if (!match || Object.hasOwn(values, match[1])) fail("invalid_argument");
    values[match[1]] = match[2];
  }
  if (!values.checkpoint || !values.states) fail("checkpoint_and_states_required");
  const states = parseStates(values.states.split(","));
  const maxRequests = values["max-requests"] === undefined ? MAX_REQUESTS : Number(values["max-requests"]);
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > MAX_REQUESTS) fail("invalid_request_budget");
  const checkpointPath = path.resolve(values.checkpoint);
  const outputPath = values.output ? path.resolve(values.output) : null;
  if (outputPath && (outputPath === checkpointPath || outputPath.startsWith(`${checkpointPath}.pages${path.sep}`)))
    fail("report_path_overlaps_checkpoint");
  return { checkpointPath, outputPath,
    policyPath: values.policy ? path.resolve(values.policy) : null, states, maxRequests };
}

function initialCheckpoint(states, now = new Date().toISOString()) {
  return {
    version: VERSION,
    endpoint: ENDPOINT,
    page_size: PAGE_SIZE,
    states,
    created_at: now,
    updated_at: now,
    partitions: Object.fromEntries(states.map((state) => [state, { status: "pending", next_page: 1, pages: null,
      advertised_count: null, attempts: 0, page_files: [], seen_ids: [] }])),
    duplicate_animal_ids: [],
  };
}

function validateCheckpoint(value, states, checkpointPath) {
  if (!value || value.version !== VERSION || value.endpoint !== ENDPOINT || value.page_size !== PAGE_SIZE ||
      JSON.stringify(value.states) !== JSON.stringify(states) || !value.partitions || !Array.isArray(value.duplicate_animal_ids))
    fail("checkpoint_scope_or_version_mismatch");
  for (const state of states) {
    const partition = value.partitions[state];
    // Version 1 checkpoints created before attempt counters are safely resumable.
    if (partition && partition.attempts === undefined) partition.attempts = 0;
    if (!partition || !["pending", "in_progress", "complete"].includes(partition.status) ||
        !Number.isSafeInteger(partition.next_page) || partition.next_page < 1 || !Number.isSafeInteger(partition.attempts) ||
        partition.attempts < 0 || !Array.isArray(partition.page_files) ||
        !Array.isArray(partition.seen_ids) || (partition.pages !== null && (!Number.isSafeInteger(partition.pages) || partition.pages < 0)) ||
        (partition.advertised_count !== null && (!Number.isSafeInteger(partition.advertised_count) || partition.advertised_count < 0)))
      fail("checkpoint_malformed");
    if (partition.next_page !== partition.page_files.length + 1 ||
        (partition.status === "pending" && partition.page_files.length !== 0) ||
        (partition.status === "complete" && (partition.pages === null ||
          partition.page_files.length !== Math.max(1, partition.pages)))) fail("checkpoint_cursor_mismatch");
    const storedIds = [];
    for (let index = 0; index < partition.page_files.length; index += 1) {
      const expected = pageFilePath(checkpointPath, state, index + 1);
      const actual = path.resolve(String(partition.page_files[index]));
      if (actual !== path.resolve(expected) || !fs.existsSync(actual) || fs.lstatSync(actual).isSymbolicLink() ||
          !fs.statSync(actual).isFile() || (fs.statSync(actual).mode & 0o077)) fail("checkpoint_page_path_invalid");
      let json;
      try { json = JSON.parse(fs.readFileSync(actual, "utf8")); } catch { fail("checkpoint_page_invalid"); }
      if (!responsePageIsComplete(json, partition, index + 1)) fail("checkpoint_page_invalid");
      storedIds.push(...animalIdSet(json));
    }
    if (new Set(storedIds).size !== storedIds.length || storedIds.length !== partition.seen_ids.length ||
        storedIds.some((id, index) => id !== partition.seen_ids[index])) fail("checkpoint_identity_mismatch");
    if (partition.pages !== null && partition.seen_ids.length > partition.advertised_count) fail("checkpoint_count_mismatch");
  }
  return value;
}

function writeJsonAtomic(file, value) {
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  fs.renameSync(temporary, file);
  fs.chmodSync(file, 0o600);
}

function readCheckpoint(file, states) {
  if (!fs.existsSync(file)) return initialCheckpoint(states);
  return validateCheckpoint(JSON.parse(fs.readFileSync(file, "utf8")), states, file);
}

function responsePageIsComplete(json, partition, page) {
  if (!json || json.errors?.length || !Array.isArray(json.data) || !json.meta) return false;
  const count = Number(json.meta.count);
  const pages = Number(json.meta.pages);
  const empty = count === 0 && pages === 0;
  if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(pages) || pages < 0 ||
      Number(json.meta.pageReturned) !== page || Number(json.meta.countReturned) !== json.data.length ||
      Number(json.meta.limit) !== PAGE_SIZE || pages !== Math.ceil(count / PAGE_SIZE) ||
      (empty ? page !== 1 || json.data.length !== 0 : page > pages)) return false;
  if (partition.pages !== null && (partition.pages !== pages || partition.advertised_count !== count)) return false;
  const expected = Math.min(PAGE_SIZE, count - (page - 1) * PAGE_SIZE);
  return json.data.length === expected;
}

function animalIdSet(json) {
  const ids = [];
  for (const row of json.data) {
    const id = String(row?.id || "").trim();
    if (!id) fail("page_missing_animal_id");
    ids.push(id);
  }
  return ids;
}

function pageFilePath(checkpointPath, state, page) {
  const folder = `${checkpointPath}.pages`;
  return path.join(folder, `${state}-${String(page).padStart(4, "0")}.json`);
}

async function runResumableDiscovery({ checkpointPath, states, maxRequests = MAX_REQUESTS, apiKey = process.env.RESCUEGROUPS_API_KEY,
  fetchImpl = fetch, now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  requestIntervalMs = 1000, maxRuntimeMs = 120000, analyzeFn = analyze, readKnown = knownSources, authorize = (env) =>
    verifyRescueGroupsAuthorization(env, ["*"], now(), "discovery"), env = process.env, authorizationPolicy = {} } = {}) {
  const orderedStates = parseStates(states);
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > MAX_REQUESTS) fail("invalid_request_budget");
  if (!Number.isSafeInteger(requestIntervalMs) || requestIntervalMs < 0 || requestIntervalMs > 10000 ||
      !Number.isSafeInteger(maxRuntimeMs) || maxRuntimeMs < 1000 || maxRuntimeMs > 10 * 60_000) fail("invalid_runtime_or_spacing");
  if (typeof apiKey !== "string" || !apiKey.trim()) fail("missing_provider_configuration");
  authorize({ ...env, ...authorizationPolicy });
  const absoluteCheckpoint = assertPrivateOutput(path.resolve(checkpointPath));
  const dataDirectory = `${absoluteCheckpoint}.pages`;
  fs.mkdirSync(path.dirname(absoluteCheckpoint), { recursive: true, mode: 0o700 });
  fs.mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  fs.chmodSync(dataDirectory, 0o700);
  let checkpoint = readCheckpoint(absoluteCheckpoint, orderedStates);
  writeJsonAtomic(absoluteCheckpoint, checkpoint);

  let requests = 0;
  let failed = null;
  const startedAt = now();
  let lastRequestAt = null;
  for (const state of orderedStates) {
    const partition = checkpoint.partitions[state];
    if (partition.status === "complete") continue;
    partition.status = "in_progress";
    while (partition.status !== "complete") {
      if (requests >= maxRequests) break;
      if (now() - startedAt >= maxRuntimeMs) { failed = "runtime_limit"; break; }
      if (lastRequestAt !== null) {
        const delayMs = Math.max(0, requestIntervalMs - (now() - lastRequestAt));
        if (now() - startedAt + delayMs >= maxRuntimeMs) { failed = "runtime_limit"; break; }
        if (delayMs) await sleep(delayMs);
      }
      const page = partition.next_page;
      const body = { data: {
        filters: [{ fieldName: "orgs.state", operation: "equals", criteria: state }],
        sort: [{ fieldName: "animals.updatedDate", direction: "desc" }],
      } };
      requests += 1;
      lastRequestAt = now();
      partition.attempts += 1;
      checkpoint.updated_at = new Date(now()).toISOString();
      writeJsonAtomic(absoluteCheckpoint, checkpoint);
      let response;
      let json;
      try {
        const url = new URL(ENDPOINT);
        url.searchParams.set("limit", String(PAGE_SIZE));
        url.searchParams.set("page", String(page));
        url.searchParams.set("include", "orgs,locations,pictures,statuses");
        response = await fetchImpl(url, { method: "POST", headers: { Authorization: apiKey,
          "Content-Type": "application/vnd.api+json", Accept: "application/vnd.api+json" }, body: JSON.stringify(body),
          signal: AbortSignal.timeout(30000) });
        if (!response.ok) {
          failed = `http_${response.status}`;
          checkpoint.last_failure = { state, page, reason: failed, at: new Date(now()).toISOString() };
          writeJsonAtomic(absoluteCheckpoint, checkpoint);
          break;
        }
        json = await response.json();
      } catch {
        failed = "request_failed";
        checkpoint.last_failure = { state, page, reason: failed, at: new Date(now()).toISOString() };
        writeJsonAtomic(absoluteCheckpoint, checkpoint);
        break;
      }
      // RescueGroups may omit data entirely when the count/pages metadata is zero.
      if (json?.meta && Number(json.meta.count) === 0 && Number(json.meta.pages) === 0 && json.data === undefined) json.data = [];
      if (!responsePageIsComplete(json, partition, page)) {
        failed = "partial_or_inconsistent_page";
        checkpoint.last_failure = { state, page, reason: failed, at: new Date(now()).toISOString(),
          meta: json?.meta && { count: json.meta.count, pages: json.meta.pages, pageReturned: json.meta.pageReturned,
            countReturned: json.meta.countReturned, limit: json.meta.limit }, returned: Array.isArray(json?.data) ? json.data.length : null };
        writeJsonAtomic(absoluteCheckpoint, checkpoint);
        break;
      }
      const ids = animalIdSet(json);
      const existing = new Set(partition.seen_ids);
      if (ids.some((id) => existing.has(id)) || new Set(ids).size !== ids.length) {
        failed = "duplicate_animal_id_within_partition";
        checkpoint.last_failure = { state, page, reason: failed, at: new Date(now()).toISOString() };
        writeJsonAtomic(absoluteCheckpoint, checkpoint);
        break;
      }
      if (partition.pages === null) {
        partition.pages = Number(json.meta.pages);
        partition.advertised_count = Number(json.meta.count);
      }
      if ((partition.pages === 0 && ids.length !== 0) ||
          (page === partition.pages && partition.seen_ids.length + ids.length !== partition.advertised_count)) {
        failed = "partition_count_mismatch";
        checkpoint.last_failure = { state, page, reason: failed, at: new Date(now()).toISOString(),
          advertised_count: partition.advertised_count, prior_count: partition.seen_ids.length, returned_count: ids.length };
        writeJsonAtomic(absoluteCheckpoint, checkpoint);
        break;
      }
      const file = pageFilePath(absoluteCheckpoint, state, page);
      writeJsonAtomic(file, json);
      partition.page_files.push(file);
      partition.seen_ids.push(...ids);
      partition.next_page += 1;
      if (partition.pages === 0 || partition.next_page > partition.pages) partition.status = "complete";
      delete checkpoint.last_failure;
      checkpoint.updated_at = new Date(now()).toISOString();
      writeJsonAtomic(absoluteCheckpoint, checkpoint);
    }
    if (failed || requests >= maxRequests) break;
  }

  const owners = new Map();
  const duplicateIds = new Set(checkpoint.duplicate_animal_ids);
  const inMemoryPages = [];
  for (const state of orderedStates) {
    const partition = checkpoint.partitions[state];
    if (partition.status !== "complete") continue;
    for (const file of partition.page_files) {
      const page = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const animal of page.data) {
        const id = String(animal.id);
        const orgId = animal.relationships?.orgs?.data?.[0]?.id || "";
        const previous = owners.get(id);
        if (previous) duplicateIds.add(id);
        else owners.set(id, orgId);
      }
      inMemoryPages.push(page);
    }
  }
  checkpoint.duplicate_animal_ids = [...duplicateIds].sort();
  checkpoint.updated_at = new Date(now()).toISOString();
  writeJsonAtomic(absoluteCheckpoint, checkpoint);
  const completeStates = orderedStates.filter((state) => checkpoint.partitions[state].status === "complete");
  let report = null;
  if (inMemoryPages.length) {
    const known = await readKnown();
    report = await analyzeFn({ inMemoryPages, pages: inMemoryPages.length,
      fetchedCount: inMemoryPages.reduce((sum, page) => sum + page.data.length, 0) }, known);
    if (duplicateIds.size) {
      const duplicateOrgIds = new Set();
      for (const page of inMemoryPages) for (const animal of page.data) if (duplicateIds.has(String(animal.id))) {
        const orgId = animal.relationships?.orgs?.data?.[0]?.id;
        if (orgId) duplicateOrgIds.add(String(orgId));
      }
      report.organizations = report.organizations.map((row) => duplicateOrgIds.has(String(row.org_id))
        ? { ...row, partition_conflict: true, qualification_status: "withheld", qualified: false,
            rejection_reasons: [...new Set([...(row.rejection_reasons || []), "cross_partition_duplicate_animal_id"])] }
        : row);
    }
  }
  const status = failed ? "partial" : completeStates.length === orderedStates.length ? "complete" : "partial";
  return { status, reason: failed || (status === "partial" ? "request_budget_reached" : null), requests,
    complete_states: completeStates, remaining_states: orderedStates.filter((state) => checkpoint.partitions[state].status !== "complete"),
    next_partition: orderedStates.find((state) => checkpoint.partitions[state].status !== "complete") || null,
    checkpoint_path: absoluteCheckpoint, duplicate_animal_ids: checkpoint.duplicate_animal_ids,
    last_failure: checkpoint.last_failure || null, report };
}

function publicSummary(result) {
  return { status: result.status, reason: result.reason, requests: result.requests, complete_states: result.complete_states,
    remaining_states: result.remaining_states, next_partition: result.next_partition,
    last_failure: result.last_failure, duplicate_animal_ids: result.duplicate_animal_ids, national: result.report?.national || null,
    organizations: result.report?.organizations || [], states: result.report?.states || [] };
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  let authorizationPolicy = {};
  if (options.policyPath) {
    const policyFile = assertPrivateOutput(options.policyPath);
    const parsed = JSON.parse(fs.readFileSync(policyFile, "utf8"));
    if (!parsed.authorization || typeof parsed.authorization !== "object") fail("authorization_policy_missing");
    authorizationPolicy = parsed.authorization;
  }
  const result = await runResumableDiscovery({ ...options, authorizationPolicy });
  if (options.outputPath) {
    const output = assertPrivateOutput(options.outputPath);
    fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
    writeJsonAtomic(output, publicSummary(result));
  }
  console.log(JSON.stringify({ status: result.status, reason: result.reason, requests: result.requests,
    complete_states: result.complete_states, remaining_states: result.remaining_states,
    next_partition: result.next_partition, last_failure: result.last_failure,
    duplicate_animal_ids: result.duplicate_animal_ids, national: result.report?.national || null }, null, 2));
  if (result.status !== "complete") process.exitCode = 2;
}

if (require.main === module) main().catch((error) => {
  console.error(JSON.stringify({ status: "unverified", reason: error.code || "discovery_failed" }));
  process.exitCode = 1;
});

module.exports = { ENDPOINT, MAX_REQUESTS, PAGE_SIZE, parseOptions, parseStates, readCheckpoint,
  responsePageIsComplete, runResumableDiscovery, validateCheckpoint, writeJsonAtomic };

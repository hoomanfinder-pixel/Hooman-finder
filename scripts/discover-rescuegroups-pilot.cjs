// Bounded, read-only RescueGroups discovery. Raw pages live only in a private
// temporary directory and are removed in finally, including on request or
// validation failures. Reports default to the OS temporary directory.

require("dotenv").config({ path: ".env.local" });

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");
const { mapAnimalToDogRow, getDogPublicationFilterReason } = require("../sync-rescuegroups-dogs.cjs");
const { firstSafeAuthoritativeUrl, resolveRescueGroupsOrganizationUrl } = require("./rescuegroups-adoption-urls.cjs");
const { verifyRescueGroupsAuthorization } = require("./dry-run-rescuegroups-pilot.cjs");

const API_URL = "https://api.rescuegroups.org/v5/public/animals/search/available/dogs/";
const PAGE_SIZE = 250;
const REPOSITORY_ROOT = process.cwd();
const DEFAULT_MAX_REQUESTS = 20;
const DEFAULT_MAX_RUNTIME_MS = 120_000;
const DEFAULT_MAX_RETRIES = 2;
const US_STATES = new Set([
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "FL", "GA", "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY", "DC",
]);

class DiscoveryError extends Error {
  constructor(code, stage, details = {}) {
    super(code);
    this.name = "DiscoveryError";
    this.code = code;
    this.stage = stage;
    this.status = Number.isInteger(details.status) ? details.status : null;
    this.retryCount = Number.isInteger(details.retryCount) ? details.retryCount : 0;
    this.requests = Number.isInteger(details.requests) ? details.requests : null;
  }
}

function clean(value) {
  const text = String(value ?? "").trim();
  return text || null;
}

function pct(n, total) {
  return total > 0 ? Math.round((n / total) * 10000) / 100 : 0;
}

function parsePositiveInteger(value, fallback, name, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) throw new Error(`${name} must be an integer from 1 to ${max}.`);
  return parsed;
}

function parseNonNegativeInteger(value, fallback, name, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > max) throw new Error(`${name} must be an integer from 0 to ${max}.`);
  return parsed;
}

function parseOptions(env = process.env) {
  return {
    maxRequests: parsePositiveInteger(env.RG_DISCOVERY_MAX_REQUESTS, DEFAULT_MAX_REQUESTS, "RG_DISCOVERY_MAX_REQUESTS", 500),
    maxRuntimeMs: parsePositiveInteger(env.RG_DISCOVERY_MAX_RUNTIME_MS, DEFAULT_MAX_RUNTIME_MS, "RG_DISCOVERY_MAX_RUNTIME_MS", 900_000),
    maxRetries: parseNonNegativeInteger(env.RG_DISCOVERY_MAX_RETRIES, DEFAULT_MAX_RETRIES, "RG_DISCOVERY_MAX_RETRIES", 5),
    timeoutMs: parsePositiveInteger(env.RG_DISCOVERY_REQUEST_TIMEOUT_MS, 20_000, "RG_DISCOVERY_REQUEST_TIMEOUT_MS", 60_000),
    maxRetryAfterMs: parsePositiveInteger(env.RG_DISCOVERY_MAX_RETRY_AFTER_MS, 60_000, "RG_DISCOVERY_MAX_RETRY_AFTER_MS", 60_000),
    requestIntervalMs: parseNonNegativeInteger(env.RG_DISCOVERY_REQUEST_INTERVAL_MS, 500, "RG_DISCOVERY_REQUEST_INTERVAL_MS", 5_000),
  };
}

function relationshipId(entity, names) {
  for (const name of names) {
    const data = entity?.relationships?.[name]?.data;
    const ref = Array.isArray(data) ? data[0] : data;
    if (ref?.id) return String(ref.id);
  }
  return null;
}

function includedMap(included) {
  return new Map((included || []).filter((x) => x?.type && x?.id).map((x) => [`${x.type}:${x.id}`, x]));
}

function includedResource(map, types, id) {
  if (!id) return null;
  for (const type of types) {
    const found = map.get(`${type}:${id}`);
    if (found) return found;
  }
  return null;
}

function resourcesForAnimal(animal, map) {
  const resources = [];
  const seen = new Set();
  for (const relationship of Object.values(animal?.relationships || {})) {
    const refs = Array.isArray(relationship?.data) ? relationship.data : [relationship?.data];
    for (const ref of refs) {
      if (!ref?.type || !ref?.id) continue;
      const resource = map.get(`${ref.type}:${ref.id}`);
      const key = `${ref.type}:${ref.id}`;
      if (resource && !seen.has(key)) {
        seen.add(key);
        resources.push(resource);
      }
    }
  }
  return resources;
}

function animalSpecificUrl(animal) {
  const attrs = animal?.attributes || {};
  return firstSafeAuthoritativeUrl(attrs.url, attrs.webpageUrl, attrs.animalUrl, attrs.adoptionUrl, attrs.link);
}

function stateValue(value) {
  const state = String(value || "").trim().toUpperCase();
  return US_STATES.has(state) ? state : null;
}

function sourceGeography(animal, org, location) {
  const orgState = stateValue(org?.attributes?.state);
  const orgCity = clean(org?.attributes?.city);
  const animalLocationState = stateValue(animal?.attributes?.locationState);
  const relatedLocationState = stateValue(location?.attributes?.state);
  const candidateState = orgState || animalLocationState || relatedLocationState;
  const candidateBasis = orgState ? "organization_directory" : animalLocationState ? "animal_location_unverified" : relatedLocationState ? "related_location_unverified" : null;
  const placementState = stateValue(animal?.attributes?.placementState);
  const placementCity = clean(animal?.attributes?.placementCity);
  return {
    candidateState,
    candidateBasis,
    organizationState: orgState,
    organizationCity: orgCity,
    explicitPlacementState: placementState,
    explicitPlacementCity: placementState && placementCity ? placementCity : null,
  };
}

function retryAfterMs(header, nowMs = Date.now()) {
  if (!header) return null;
  const value = String(header).trim();
  if (/^\d+$/.test(value)) {
    const milliseconds = Math.ceil(Number(value) * 1000);
    return Number.isFinite(milliseconds) ? milliseconds : null;
  }
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - nowMs) : null;
}

function retryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function validateEnvelope(json) {
  if (!json || typeof json !== "object" || !Array.isArray(json.data) || !json.meta || typeof json.meta !== "object") return false;
  const count = Number(json.meta.count);
  const pages = Number(json.meta.pages);
  return Number.isSafeInteger(count) && count >= 0 && Number.isSafeInteger(pages) && pages >= 1;
}

function sanitizeError(error) {
  const known = error instanceof DiscoveryError;
  return {
    status: known ? (error.status ? `http_${error.status}` : "not_available") : "not_available",
    stage: known ? error.stage : "discovery",
    code: known ? error.code : "unexpected_error",
    retries: known ? error.retryCount : 0,
    requests: known ? error.requests : null,
    outcome: known && ["request_limit", "runtime_limit", "incomplete_snapshot", "invalid_envelope", "retry_after_exceeds_wait_limit"].includes(error.code) ? "unverified" : "failed",
  };
}

function assertPrivateOutput(filename, repositoryRoot = REPOSITORY_ROOT) {
  const absolutePath = path.resolve(filename);
  let resolvedPath = absolutePath;
  if (fs.existsSync(absolutePath)) resolvedPath = fs.realpathSync(absolutePath);
  else {
    let ancestor = path.dirname(absolutePath);
    const suffix = [path.basename(absolutePath)];
    while (!fs.existsSync(ancestor)) {
      suffix.unshift(path.basename(ancestor));
      ancestor = path.dirname(ancestor);
    }
    resolvedPath = path.join(fs.realpathSync(ancestor), ...suffix);
  }
  const relativePath = path.relative(fs.realpathSync(repositoryRoot), resolvedPath);
  if (!relativePath || (!relativePath.startsWith(`..${path.sep}`) && relativePath !== ".." && !path.isAbsolute(relativePath))) {
    throw new Error("Discovery reports must be written outside the public repository.");
  }
  return absolutePath;
}

function createFeedClient({ fetchImpl = fetch, apiKey, config = parseOptions(), tempRoot = os.tmpdir(), now = Date.now, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  let requests = 0;
  let retries = 0;
  const startedAt = now();
  let lastRequestAt = null;
  function assertWithinBudget() {
    if (requests >= config.maxRequests) throw new DiscoveryError("request_limit", "fetch", { requests, retryCount: retries });
    if (now() - startedAt >= config.maxRuntimeMs) throw new DiscoveryError("runtime_limit", "fetch", { requests, retryCount: retries });
  }
  async function fetchPage(page) {
    const url = new URL(API_URL);
    url.searchParams.set("limit", String(PAGE_SIZE));
    url.searchParams.set("page", String(page));
    url.searchParams.set("include", "orgs,locations,pictures,statuses");
    url.searchParams.set("sort", "-animals.updatedDate");
    for (let attempt = 0; attempt <= config.maxRetries; attempt += 1) {
      if (lastRequestAt !== null && config.requestIntervalMs > 0) {
        const spacing = Math.max(0, config.requestIntervalMs - (now() - lastRequestAt));
        if (now() - startedAt + spacing >= config.maxRuntimeMs) throw new DiscoveryError("runtime_limit", "request_spacing", { requests, retryCount: retries });
        if (spacing > 0) await sleep(spacing);
      }
      assertWithinBudget();
      requests += 1;
      lastRequestAt = now();
      let waitMs = null;
      try {
        const response = await fetchImpl(url, {
          headers: { Authorization: apiKey, Accept: "application/vnd.api+json" },
          signal: AbortSignal.timeout(Math.min(config.timeoutMs, Math.max(1, config.maxRuntimeMs - (now() - startedAt)))),
        });
        if (!response.ok) {
          const status = response.status;
          const retryHeader = response.headers?.get?.("retry-after");
          if (!retryableStatus(status) || attempt >= config.maxRetries) {
            throw new DiscoveryError("http_failure", "fetch", { status, retryCount: retries, requests });
          }
          waitMs = retryAfterMs(retryHeader, now());
          if (waitMs === null) waitMs = 500 * (2 ** attempt);
        } else {
          let json;
          try { json = await response.json(); } catch {
            if (attempt >= config.maxRetries) throw new DiscoveryError("malformed_json", "validation", { status: response.status, retryCount: retries, requests });
            waitMs = 500 * (2 ** attempt);
          }
          if (json !== undefined) {
            if (validateEnvelope(json)) return json;
            if (attempt >= config.maxRetries) throw new DiscoveryError("invalid_envelope", "validation", { status: response.status, retryCount: retries, requests });
            waitMs = 500 * (2 ** attempt);
          }
        }
      } catch (error) {
        if (error instanceof DiscoveryError) throw error;
        if (attempt >= config.maxRetries) throw new DiscoveryError("network_or_timeout", "fetch", { retryCount: retries, requests });
        waitMs = 500 * (2 ** attempt);
      }
      const boundedWait = Math.min(waitMs, config.maxRetryAfterMs);
      if (waitMs > config.maxRetryAfterMs) {
        throw new DiscoveryError("retry_after_exceeds_wait_limit", "retry_wait", { requests, retryCount: retries });
      }
      if (now() - startedAt + boundedWait >= config.maxRuntimeMs) {
        throw new DiscoveryError("runtime_limit", "retry_wait", { requests, retryCount: retries });
      }
      retries += 1;
      await sleep(boundedWait);
    }
    throw new DiscoveryError("retry_exhausted", "fetch", { requests, retryCount: retries });
  }

  async function fetchNationalFeed() {
    const snapshotDir = fs.mkdtempSync(path.join(tempRoot, "hooman-rg-discovery-"));
    try {
      fs.chmodSync(snapshotDir, 0o700);
      let pages = 1;
      let advertisedCount = null;
      let fetchedCount = 0;
      const seen = new Set();
      for (let page = 1; page <= pages; page += 1) {
        const json = await fetchPage(page);
        if (page === 1) {
          pages = Number(json.meta.pages);
          advertisedCount = Number(json.meta.count);
          if (pages > config.maxRequests) throw new DiscoveryError("request_limit", "pagination", { requests, retryCount: retries });
        } else if (Number(json.meta.pages) !== pages || Number(json.meta.count) !== advertisedCount) {
          throw new DiscoveryError("incomplete_snapshot", "pagination", { requests, retryCount: retries });
        }
        if (config.strictPagination) {
          const expected = Math.min(PAGE_SIZE, advertisedCount - fetchedCount);
          if (json.errors || json.meta.pageReturned !== page || json.meta.limit !== PAGE_SIZE ||
              json.meta.countReturned !== json.data.length || json.data.length !== expected ||
              pages !== Math.max(1, Math.ceil(advertisedCount / PAGE_SIZE))) {
            throw new DiscoveryError("incomplete_snapshot", "pagination");
          }
          for (const animal of json.data) {
            const id = clean(animal?.id);
            if (!id || seen.has(id)) throw new DiscoveryError("incomplete_snapshot", "pagination");
            seen.add(id);
          }
        }
        fetchedCount += json.data.length;
        fs.writeFileSync(path.join(snapshotDir, `${String(page).padStart(4, "0")}.json`), JSON.stringify(json), { mode: 0o600 });
      }
      if (fetchedCount !== advertisedCount || (advertisedCount === 0 && pages !== 1)) {
        throw new DiscoveryError("incomplete_snapshot", "pagination", { requests, retryCount: retries });
      }
      return { snapshotDir, pages, advertisedCount, fetchedCount, requests, retries, elapsedMs: now() - startedAt };
    } catch (error) {
      fs.rmSync(snapshotDir, { recursive: true, force: true });
      if (error instanceof DiscoveryError) {
        error.requests = requests;
        error.retryCount = retries;
      }
      throw error;
    }
  }
  return { fetchNationalFeed, getDiagnostics: () => ({ requests, retries, elapsedMs: now() - startedAt }) };
}

async function knownSources(config = parseOptions(), { remainingMs = config.maxRuntimeMs } = {}) {
  const boundedFetch = (input, init = {}) => {
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(config.timeoutMs, config.maxRuntimeMs, remainingMs)));
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return fetch(input, { ...init, signal });
  };
  const client = createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: boundedFetch },
  });
  const { data, error } = await client.from("ingestion_sources")
    .select("external_org_id,display_name,enabled,publication_eligible,shelter_id,last_sync_status");
  if (error) throw new DiscoveryError("registry_read_failed", "registry");
  const rows = data || [];
  const map = new Map(rows.map((row) => [String(row.external_org_id), row]));
  return { map, duplicateExternalOrgIds: rows.length - map.size };
}

function qualification(metrics) {
  const rejectionReasons = [];
  if (!metrics.state) rejectionReasons.push("invalid_or_missing_organization_state");
  if (metrics.dog_count < 2) rejectionReasons.push("roster_too_small");
  if (metrics.photo_coverage_pct < 90) rejectionReasons.push("photo_coverage_below_90pct");
  if (metrics.adoption_destination_coverage_pct < 90) rejectionReasons.push("adoption_destination_coverage_below_90pct");
  if (metrics.description_coverage_pct < 50) rejectionReasons.push("biography_coverage_below_50pct");
  if (metrics.publication_ready_pct < 70) rejectionReasons.push("publication_ready_below_70pct");
  if (metrics.identity_issue_count > 0) rejectionReasons.push("identity_issues");
  if (metrics.duplicate_animal_count > 0) rejectionReasons.push("duplicate_animals");
  const sizeScore = Math.min(5, Math.log2(Math.max(1, metrics.dog_count)));
  const score = Math.max(0, Math.round((
    metrics.adoption_destination_coverage_pct * 0.3 + metrics.photo_coverage_pct * 0.25 +
    metrics.publication_ready_pct * 0.25 + metrics.description_coverage_pct * 0.08 +
    metrics.organization_directory_location_coverage_pct * 0.05 +
    metrics.animal_specific_link_coverage_pct * 0.05 + sizeScore * 0.4 - metrics.pending_or_courtesy_pct * 0.1
  ) * 10) / 10);
  if (score < 80) rejectionReasons.push("quality_score_below_80");
  return { score, qualified: rejectionReasons.length === 0, qualification_status: rejectionReasons.length ? "not_qualified" : "qualified_for_manual_review", rejection_reasons: rejectionReasons };
}

async function analyze(feed, knownResult, options = {}) {
  const known = knownResult.map || knownResult;
  const knownDuplicates = knownResult.duplicateExternalOrgIds || 0;
  const { getRescueGroupsPublicationIneligibilityReason } = await import("../src/lib/dogVisibility.js");
  const orgs = new Map();
  const animalOwners = new Map();
  let invalidStateAnimals = 0;
  let missingOrgAnimals = 0;
  let duplicateAnimalRows = 0;
  const checkedAt = new Date(options.referenceTime || Date.now()).toISOString();
  for (let page = 1; page <= feed.pages; page += 1) {
    const json = feed.inMemoryPages?.[page - 1] ?? JSON.parse(fs.readFileSync(path.join(feed.snapshotDir, `${String(page).padStart(4, "0")}.json`), "utf8"));
    const map = includedMap(json.included || []);
    for (const animal of json.data) {
      const orgId = relationshipId(animal, ["orgs", "org", "organization", "organizations"]);
      const locationId = relationshipId(animal, ["locations", "location"]);
      const org = includedResource(map, ["orgs", "organizations"], orgId);
      const location = includedResource(map, ["locations", "location"], locationId);
      if (!orgId) { missingOrgAnimals += 1; continue; }
      const geography = sourceGeography(animal, org, location);
      if (!geography.candidateState) { invalidStateAnimals += 1; continue; }
      const attrs = org?.attributes || {};
      if (!orgs.has(orgId)) {
        orgs.set(orgId, {
          org_id: orgId,
          name: clean(attrs.name) || clean(animal?.attributes?.orgName) || `RescueGroups org ${orgId}`,
          state: geography.candidateState,
          state_basis: geography.candidateBasis,
          organization_city: geography.organizationCity || (geography.candidateBasis === "organization_directory" ? null : clean(location?.attributes?.city)),
          organization_url: firstSafeAuthoritativeUrl(attrs.adoptionUrl, attrs.url, attrs.website),
          attribution_url: resolveRescueGroupsOrganizationUrl({ orgId, candidates: [attrs.url, attrs.website] }),
          known_source: known.get(orgId) || null,
          duplicate_animal_count: 0,
          counts: { total: 0, photo: 0, destination: 0, animalLink: 0, description: 0, organizationLocation: 0, explicitPlacementFields: 0, pendingCourtesy: 0, publishable: 0, identity: 0 },
          rejectionCounts: {},
        });
      }
      const group = orgs.get(orgId);
      const animalId = clean(animal?.id);
      if (animalId) {
        const owner = animalOwners.get(animalId);
        if (owner && owner !== orgId) {
          duplicateAnimalRows += 1;
          group.duplicate_animal_count += 1;
          const ownerGroup = orgs.get(owner);
          if (ownerGroup) ownerGroup.duplicate_animal_count += 1;
        } else animalOwners.set(animalId, orgId);
      }
      const fakeSource = {
        name: group.name, city: group.organization_city, state: group.state, rescueGroupsOrgId: group.org_id,
        supabaseShelterId: group.known_source?.shelter_id || null, ingestionSourceId: "discovery-simulation-only",
        ingestionSourceState: { id: "discovery-simulation-only", source_type: "rescuegroups", external_org_id: group.org_id, enabled: true, publication_eligible: true, last_successful_sync_at: checkedAt },
      };
      const row = mapAnimalToDogRow(animal, resourcesForAnimal(animal, map), fakeSource);
      if (!row.adoption_url && group.organization_url) { row.adoption_url = group.organization_url; row.source_url = group.organization_url; }
      const counts = group.counts;
      counts.total += 1;
      if (row.photo_url) counts.photo += 1;
      if (row.adoption_url) counts.destination += 1;
      if (animalSpecificUrl(animal)) counts.animalLink += 1;
      if (row.description) counts.description += 1;
      if (group.organization_city && group.state) counts.organizationLocation += 1;
      if (geography.explicitPlacementCity && geography.explicitPlacementState) counts.explicitPlacementFields += 1;
      if (row.adoption_pending || animal?.attributes?.isCourtesyListing === true) counts.pendingCourtesy += 1;
      if (!row.rescuegroups_id || row.rescuegroups_id !== row.external_id) counts.identity += 1;
      const reason = getDogPublicationFilterReason(row) || getRescueGroupsPublicationIneligibilityReason(row);
      if (reason) group.rejectionCounts[reason] = (group.rejectionCounts[reason] || 0) + 1;
      else counts.publishable += 1;
    }
  }

  const rows = [];
  for (const group of orgs.values()) {
    const counts = group.counts;
    const total = counts.total;
    const metrics = {
      org_id: group.org_id, name: group.name, state: group.state,
      state_basis: group.state_basis,
      organization_city: group.organization_city,
      geography_note: "state is candidate discovery geography; it is not verified dog placement",
      dog_count: total,
      estimated_publishable_dogs: counts.publishable,
      photo_coverage_pct: pct(counts.photo, total),
      adoption_destination_coverage_pct: pct(counts.destination, total),
      animal_specific_link_coverage_pct: pct(counts.animalLink, total),
      description_coverage_pct: pct(counts.description, total),
      organization_directory_location_coverage_pct: pct(counts.organizationLocation, total),
      explicit_animal_placement_fields_pct: pct(counts.explicitPlacementFields, total),
      placement_field_semantics: "not independently verified; do not equate with shelter directory geography",
      pending_or_courtesy_pct: pct(counts.pendingCourtesy, total),
      publication_ready_pct: pct(counts.publishable, total),
      identity_issue_count: counts.identity,
      duplicate_animal_count: group.duplicate_animal_count,
      rejection_counts: group.rejectionCounts,
      already_known: Boolean(group.known_source),
      known_enabled: group.known_source?.enabled ?? null,
      known_publication_eligible: group.known_source?.publication_eligible ?? null,
      source_reliability_status: group.known_source ? "existing_source_history_requires_review" : "unverified_new_source",
      organization_url: group.organization_url || group.attribution_url,
    };
    rows.push({ ...metrics, ...qualification(metrics) });
  }
  const stateMap = new Map();
  for (const row of rows) {
    if (!stateMap.has(row.state)) stateMap.set(row.state, { state: row.state, available_dogs: 0, organizations: 0, qualified_dogs: 0, qualified_organizations: 0 });
    const state = stateMap.get(row.state);
    state.available_dogs += row.dog_count;
    state.organizations += 1;
    if (row.qualified && !row.already_known) {
      state.qualified_dogs += row.estimated_publishable_dogs;
      state.qualified_organizations += 1;
    }
  }
  return {
    generated_at: checkedAt,
    mode: "READ ONLY — QUALIFICATION ONLY; NO SOURCE ACTIVATION OR DOG PUBLICATION",
    national: {
      api_available_dogs: feed.fetchedCount,
      valid_us_dogs: rows.reduce((sum, row) => sum + row.dog_count, 0),
      valid_us_organizations: rows.length,
      valid_us_states: stateMap.size,
      qualified_new_source_organizations: rows.filter((row) => row.qualified && !row.already_known).length,
      qualified_new_source_candidate_dogs: rows.filter((row) => row.qualified && !row.already_known).reduce((sum, row) => sum + row.estimated_publishable_dogs, 0),
      invalid_state_animals: invalidStateAnimals,
      missing_org_animals: missingOrgAnimals,
      duplicate_animal_rows: duplicateAnimalRows,
      duplicate_registry_org_ids: knownDuplicates,
      api_pages: feed.pages,
    },
    states: [...stateMap.values()].sort((a, b) => b.available_dogs - a.available_dogs || a.state.localeCompare(b.state)),
    organizations: rows.sort((a, b) => b.score - a.score || b.estimated_publishable_dogs - a.estimated_publishable_dogs || a.name.localeCompare(b.name)),
  };
}

function estimateEnrichment(dogs, options = {}) {
  const dailyCap = parsePositiveInteger(options.dailyCap, 100, "dailyCap", 100);
  const inputTokensPerDog = parsePositiveInteger(options.inputTokensPerDog, 4100, "inputTokensPerDog", 100_000);
  const outputTokensPerDog = parsePositiveInteger(options.outputTokensPerDog, 900, "outputTokensPerDog", 20_000);
  const inputPricePerMillion = Number(options.inputPricePerMillion ?? 0.15);
  const outputPricePerMillion = Number(options.outputPricePerMillion ?? 0.60);
  const inputTokens = dogs * inputTokensPerDog;
  const outputTokens = dogs * outputTokensPerDog;
  return {
    dogs,
    model: options.model || "gpt-4o-mini",
    input_tokens_estimate: inputTokens,
    output_tokens_estimate: outputTokens,
    processing_days_at_existing_cap: Math.ceil(dogs / dailyCap),
    estimated_cost_usd: Math.round(((inputTokens * inputPricePerMillion + outputTokens * outputPricePerMillion) / 1_000_000) * 1_000_000) / 1_000_000,
    note: "Upper-bound estimate if all candidate dogs are new and eligible; existing backlog and remaining daily capacity may extend processing time. No enrichment is queued.",
  };
}

async function runDiscovery({ fetchImpl = fetch, apiKey, config = parseOptions(), tempRoot = os.tmpdir(), readKnownSources = knownSources, analyzeFn = analyze, referenceTime, env = process.env } = {}) {
  verifyRescueGroupsAuthorization(env, ["*"], Date.now(), "discovery");
  const runStartedAt = Date.now();
  const client = createFeedClient({ fetchImpl, apiKey, config, tempRoot });
  let feed;
  let snapshotDir;
  try {
    feed = await client.fetchNationalFeed();
    snapshotDir = feed.snapshotDir;
    const remainingMs = config.maxRuntimeMs - (Date.now() - runStartedAt);
    if (remainingMs <= 0) throw new DiscoveryError("runtime_limit", "registry", { requests: feed.requests, retryCount: feed.retries });
    const known = await readKnownSources(config, { remainingMs });
    if (Date.now() - runStartedAt >= config.maxRuntimeMs) throw new DiscoveryError("runtime_limit", "registry", { requests: feed.requests, retryCount: feed.retries });
    const report = await analyzeFn(feed, known, { referenceTime });
    const elapsedMs = Date.now() - runStartedAt;
    if (elapsedMs >= config.maxRuntimeMs) throw new DiscoveryError("runtime_limit", "analysis", { requests: feed.requests, retryCount: feed.retries });
    report.discovery = { status: "complete", requests: feed.requests, retries: feed.retries, elapsed_ms: elapsedMs };
    return { report, status: "complete" };
  } finally {
    if (snapshotDir) fs.rmSync(snapshotDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const parsed = { output: path.join(os.tmpdir(), `rescuegroups-discovery-${process.pid}.json`) };
  for (const arg of argv) {
    if (arg.startsWith("--output=")) parsed.output = path.resolve(arg.slice("--output=".length));
    else if (arg.startsWith("--max-requests=")) parsed.maxRequests = arg.slice("--max-requests=".length);
    else if (arg.startsWith("--max-runtime-ms=")) parsed.maxRuntimeMs = arg.slice("--max-runtime-ms=".length);
    else if (arg.startsWith("--max-retries=")) parsed.maxRetries = arg.slice("--max-retries=".length);
  }
  return parsed;
}

async function main() {
  verifyRescueGroupsAuthorization(process.env, ["*"], Date.now(), "discovery");
  for (const key of ["RESCUEGROUPS_API_KEY", "VITE_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"]) {
    if (!process.env[key]) throw new DiscoveryError("missing_configuration", "configuration");
  }
  const cli = parseCliArgs(process.argv.slice(2));
  const envConfig = {
    ...process.env,
    ...(cli.maxRequests ? { RG_DISCOVERY_MAX_REQUESTS: cli.maxRequests } : {}),
    ...(cli.maxRuntimeMs ? { RG_DISCOVERY_MAX_RUNTIME_MS: cli.maxRuntimeMs } : {}),
    ...(cli.maxRetries !== undefined ? { RG_DISCOVERY_MAX_RETRIES: cli.maxRetries } : {}),
  };
  const result = await runDiscovery({ apiKey: process.env.RESCUEGROUPS_API_KEY, config: parseOptions(envConfig) });
  const output = assertPrivateOutput(cli.output);
  const report = { ...result.report, enrichment_estimate: estimateEnrichment(result.report.national.qualified_new_source_candidate_dogs) };
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(output, 0o600);
  console.log(JSON.stringify({ discovery: report.discovery, national: report.national, states: report.states.length, output: "aggregate_only" }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ discovery: "unverified", error: sanitizeError(error) }));
    process.exitCode = 1;
  });
}

module.exports = {
  DiscoveryError, analyze, assertPrivateOutput, clean, createFeedClient, estimateEnrichment,
  knownSources, parseOptions, parsePositiveInteger, qualification, retryAfterMs,
  runDiscovery, sanitizeError, sourceGeography, validateEnvelope,
};

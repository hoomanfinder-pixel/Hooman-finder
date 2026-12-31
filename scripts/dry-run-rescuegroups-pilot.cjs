/* eslint-disable no-console */

// Read-only source rehearsal. Every report, age, limit, and authorization gate
// is validated before the Supabase client is created or RescueGroups is called.

require("dotenv").config({ path: ".env.local" });

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");
const { fetchDogsForRescue } = require("../sync-rescuegroups-dogs.cjs");

const REPOSITORY_ROOT = process.cwd();
const INPUT = process.env.RG_PILOT_SELECTION_PATH || path.join(REPOSITORY_ROOT, "reports", "rescuegroups-pilot-selection.json");
const OUTPUT = process.env.RG_PILOT_DRY_RUN_OUTPUT || path.join(os.tmpdir(), `rescuegroups-pilot-dry-run-${process.pid}.json`);
const MAX_SOURCES = 2;
const MAX_CANDIDATE_DOGS = 250;
const MAX_SELECTION_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_EVIDENCE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_DRY_RUN_REQUESTS = 32;
const MAX_DRY_RUN_RUNTIME_MS = 180_000;
const MAX_DRY_RUN_REQUEST_TIMEOUT_MS = 20_000;

function normalizeName(value) {
  return String(value || "").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]/g, "");
}

function normalizePlace(value) {
  return String(value || "").trim().toLowerCase();
}

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function parseTime(value) {
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : null;
}

function validateSelection(selection, { now = Date.now() } = {}) {
  if (!selection || typeof selection !== "object" || !Array.isArray(selection.selected)) fail("invalid_selection_report");
  if (!String(selection.mode || "").includes("MANUAL REVIEW ONLY")) fail("selection_not_manual_review_report");
  if (selection.coverage_verification?.status !== "verified") fail("coverage_evidence_unverified");
  if (selection.qualification_status !== "qualified_for_manual_review") fail("selection_not_qualified");
  if (!Array.isArray(selection.states)) fail("selection_states_missing");

  const generatedAt = parseTime(selection.generated_at);
  const discoveryAt = parseTime(selection.source_report_generated_at);
  const coverageAt = parseTime(selection.coverage_report_generated_at);
  if (generatedAt === null || now - generatedAt < -5 * 60_000 || now - generatedAt > MAX_SELECTION_AGE_MS) fail("selection_expired_or_invalid_timestamp");
  if (discoveryAt === null || now - discoveryAt < -5 * 60_000 || now - discoveryAt > MAX_EVIDENCE_AGE_MS) fail("discovery_evidence_expired_or_invalid");
  if (coverageAt === null || now - coverageAt < -5 * 60_000 || now - coverageAt > MAX_EVIDENCE_AGE_MS) fail("coverage_evidence_expired_or_invalid");

  const configuredSources = Number(selection.limits?.max_organizations);
  const configuredDogs = Number(selection.limits?.max_candidate_dogs);
  if (!Number.isSafeInteger(configuredSources) || configuredSources < 1 || configuredSources > MAX_SOURCES) fail("invalid_source_limit");
  if (!Number.isSafeInteger(configuredDogs) || configuredDogs < 1 || configuredDogs > MAX_CANDIDATE_DOGS) fail("invalid_candidate_limit");
  if (selection.selected.length < 1 || selection.selected.length > Math.min(configuredSources, MAX_SOURCES)) fail("selected_source_count_out_of_bounds");
  const ids = selection.selected.map((source) => String(source.org_id || ""));
  if (ids.some((id) => !id) || new Set(ids).size !== ids.length) fail("duplicate_or_missing_source_ids");
  let candidateDogs = 0;
  const names = new Set();
  for (const source of selection.selected) {
    const nameKey = `${normalizeName(source.name)}:${String(source.state || "").toUpperCase()}`;
    if (!normalizeName(source.name) || names.has(nameKey)) fail("duplicate_or_missing_source_identity");
    names.add(nameKey);
    if (source.qualification_status !== "qualified_for_manual_review" || source.manual_review_eligible !== true || source.qualified !== true) fail("source_not_qualified");
    if (source.state_basis !== "organization_directory") fail("source_geography_unverified");
    if (source.source_activation !== "not_performed" || source.dog_publication !== "not_performed") fail("selection_has_side_effect_status");
    if (Number(source.duplicate_animal_count || 0) > 0 || Number(source.identity_issue_count || 0) > 0) fail("source_identity_safety_gate_failed");
    const count = Number(source.estimated_publishable_dogs);
    if (!Number.isSafeInteger(count) || count < 1) fail("invalid_candidate_dog_count");
    candidateDogs += count;
  }
  if (candidateDogs > Math.min(configuredDogs, MAX_CANDIDATE_DOGS)) fail("candidate_dog_limit_exceeded");
  if (Number(selection.estimated_candidate_dogs) !== candidateDogs || Number(selection.expected_qualified_dogs) !== candidateDogs) fail("selection_dog_totals_mismatch");
  const selectedStates = [...new Set(selection.selected.map((source) => source.state))];
  if (selectedStates.some((state) => !selection.states.includes(state)) || selection.states.some((state) => !selectedStates.includes(state))) fail("selection_state_totals_mismatch");
  if (!Array.isArray(selection.cohorts) || !selection.cohorts.some((cohort) => cohort.name === "A" && cohort.organizations?.length === selection.selected.length)) fail("selection_cohort_evidence_missing");
  return { organizationIds: ids, candidateDogs, selectedStates };
}

function parseList(value) {
  return String(value || "").split(",").map((entry) => entry.trim()).filter(Boolean);
}

const PROVIDER_REVALIDATION_MS = 30 * 24 * 60 * 60 * 1000;

function authorizationLifecycleExpiresAt(env) {
  const checkedAt = parseTime(env.RG_RESCUEGROUPS_AUTHORIZATION_REVALIDATED_AT || env.RG_RESCUEGROUPS_AUTHORIZATION_ISSUED_AT);
  const hasProviderExpiry = Boolean(env.RG_RESCUEGROUPS_PROVIDER_EXPIRES_AT);
  const providerExpiresAt = hasProviderExpiry ? parseTime(env.RG_RESCUEGROUPS_PROVIDER_EXPIRES_AT) : null;
  if (checkedAt === null || (hasProviderExpiry && providerExpiresAt === null)) return null;
  return Math.min(checkedAt + PROVIDER_REVALIDATION_MS, providerExpiresAt ?? Infinity);
}

function verifyRescueGroupsAuthorization(env, organizationIds, now = Date.now(), action = "dry-run") {
  // Registration provenance is standing and revocable. It has no synthetic
  // daily expiry. A provider-imposed expiry is enforced when one is supplied.
  // Revalidation is an internal freshness control, separate from that term.
  const status = env.RG_RESCUEGROUPS_AUTHORIZATION_STATUS;
  const authorizationId = String(env.RG_RESCUEGROUPS_AUTHORIZATION_ID || "").trim();
  const issuedAt = parseTime(env.RG_RESCUEGROUPS_AUTHORIZATION_ISSUED_AT);
  const providerExpiresAt = env.RG_RESCUEGROUPS_PROVIDER_EXPIRES_AT
    ? parseTime(env.RG_RESCUEGROUPS_PROVIDER_EXPIRES_AT) : null;
  const checkedAt = parseTime(env.RG_RESCUEGROUPS_AUTHORIZATION_REVALIDATED_AT || env.RG_RESCUEGROUPS_AUTHORIZATION_ISSUED_AT);
  const actions = parseList(env.RG_RESCUEGROUPS_AUTHORIZED_ACTIONS);
  const authorizedOrgIds = parseList(env.RG_RESCUEGROUPS_AUTHORIZED_ORG_IDS);
  if (status !== "verified" || !authorizationId || issuedAt === null || issuedAt > now ||
      (env.RG_RESCUEGROUPS_PROVIDER_EXPIRES_AT && (providerExpiresAt === null || providerExpiresAt <= now)) ||
      checkedAt === null || checkedAt > now || now - checkedAt > PROVIDER_REVALIDATION_MS)
    fail("rescuegroups_authorization_missing_expired_or_unverified");
  const wildcardScopeAllowed = action === "discovery" && authorizedOrgIds.includes("*");
  if (!actions.includes(action) || (!wildcardScopeAllowed && organizationIds.some((id) => !authorizedOrgIds.includes(id))))
    fail("rescuegroups_authorization_scope_mismatch");
  return { authorizationId, providerExpiresAt: providerExpiresAt === null ? null : new Date(providerExpiresAt).toISOString(),
    revalidatedAt: new Date(checkedAt).toISOString(), action };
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
    fail("report_output_must_be_outside_public_repository");
  }
  return absolutePath;
}

function createBoundedFetch(fetchImpl, { maxRequests = MAX_DRY_RUN_REQUESTS, maxRuntimeMs = MAX_DRY_RUN_RUNTIME_MS, timeoutMs = MAX_DRY_RUN_REQUEST_TIMEOUT_MS, startedAt = Date.now() } = {}) {
  let requests = 0;
  const boundedFetch = async (input, init = {}) => {
    if (requests >= maxRequests) fail("dry_run_request_limit_exceeded");
    const remaining = maxRuntimeMs - (Date.now() - startedAt);
    if (remaining <= 0) fail("dry_run_runtime_limit_exceeded");
    requests += 1;
    const timeout = AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, remaining)));
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    return fetchImpl(input, { ...init, signal });
  };
  boundedFetch.getRequestCount = () => requests;
  return boundedFetch;
}

function classifyShelter(source, shelters) {
  const orgMatches = shelters.filter((shelter) => String(shelter.rescuegroups_org_id || "") === String(source.org_id));
  if (orgMatches.length > 1) return { action: "ambiguous", reason: "duplicate_rescuegroups_org_id", matches: orgMatches.map((row) => row.id) };
  if (orgMatches.length === 1) return { action: "match_by_org_id", shelter_id: orgMatches[0].id };
  const nameMatches = shelters.filter((shelter) => normalizeName(shelter.name) === normalizeName(source.name));
  const city = source.organization_city || source.city || null;
  const geographicMatches = nameMatches.filter((shelter) => normalizePlace(shelter.state) === normalizePlace(source.state) && normalizePlace(shelter.city) === normalizePlace(city));
  if (geographicMatches.length > 1) return { action: "ambiguous", reason: "duplicate_name_and_geography", matches: geographicMatches.map((row) => row.id) };
  if (geographicMatches.length === 1) {
    const match = geographicMatches[0];
    if (match.rescuegroups_org_id && String(match.rescuegroups_org_id) !== String(source.org_id)) return { action: "conflict", reason: "name_match_linked_to_different_org", shelter_id: match.id, existing_org_id: match.rescuegroups_org_id };
    return { action: "match_by_name_and_geography", shelter_id: match.id };
  }
  return { action: "create", cross_state_same_name_count: nameMatches.filter((shelter) => normalizePlace(shelter.state) !== normalizePlace(source.state)).length };
}

function countBy(values) {
  const counts = {};
  for (const value of values) counts[value] = (counts[value] || 0) + 1;
  return counts;
}

function buildReport(selection, fetched, shelters, existingDogs, now = new Date()) {
  const allIds = fetched.flatMap(({ dogs }) => dogs.map((dog) => String(dog.rescuegroups_id)));
  const existingById = new Map((existingDogs || []).map((dog) => [String(dog.rescuegroups_id), dog]));
  const counts = countBy(allIds);
  const crossRosterDuplicateCount = Object.values(counts).filter((count) => count > 1).length;
  const organizations = fetched.map(({ organization, dogs }) => {
    const accepted = dogs.filter((dog) => !dog._publicationFilterReason);
    const rejected = dogs.filter((dog) => dog._publicationFilterReason);
    const collisions = dogs.filter((dog) => {
      const existing = existingById.get(String(dog.rescuegroups_id));
      return existing && String(existing.rescuegroups_org_id || "") !== String(organization.org_id);
    });
    const updates = dogs.filter((dog) => existingById.has(String(dog.rescuegroups_id))).length;
    const rejectedReasons = countBy(rejected.map((dog) => dog._publicationFilterReason));
    return {
      org_id: organization.org_id,
      name: organization.name,
      state: organization.state,
      fetched: dogs.length,
      accepted: accepted.length,
      rejected: rejected.length,
      would_insert: accepted.filter((dog) => !existingById.has(String(dog.rescuegroups_id))).length,
      would_update: updates,
      publication_eligible: accepted.length,
      missing_links: dogs.filter((dog) => !dog.adoption_url).length,
      missing_photos: dogs.filter((dog) => !dog.photo_url).length,
      invalid_states: dogs.filter((dog) => !/^(?:A[LKZR]|C[AOT]|D[CE]|F[LM]|G[AU]|HI|I[ADLN]|K[SY]|LA|M[ADEHINOPST]|N[CDEHJMVY]|O[HKR]|P[A R]|RI|S[CD]|T[NX]|UT|V[AIT]|W[AIVY])$/.test(String(dog.placement_state || "").toUpperCase())).length,
      pending_or_unavailable: dogs.filter((dog) => dog.adoption_pending || dog.adoptable !== true).length,
      potential_duplicate_count: collisions.length,
      rejection_reasons: rejectedReasons,
      shelter: classifyShelter(organization, shelters || []),
    };
  });
  const stateRows = selection.states.map((state) => {
    const rows = organizations.filter((row) => row.state === state);
    return {
      state,
      organizations: rows.length,
      fetched: rows.reduce((sum, row) => sum + row.fetched, 0),
      publication_eligible: rows.reduce((sum, row) => sum + row.publication_eligible, 0),
      rejected: rows.reduce((sum, row) => sum + row.rejected, 0),
    };
  });
  const aggregateReasons = {};
  for (const row of organizations) for (const [reason, count] of Object.entries(row.rejection_reasons)) aggregateReasons[reason] = (aggregateReasons[reason] || 0) + count;
  const totalFetched = organizations.reduce((sum, row) => sum + row.fetched, 0);
  const totalEligible = organizations.reduce((sum, row) => sum + row.publication_eligible, 0);
  const totalWouldInsert = organizations.reduce((sum, row) => sum + row.would_insert, 0);
  return {
    generated_at: now.toISOString(),
    mode: "READ ONLY — NO SOURCE REGISTRATION, ACTIVATION, OR PUBLICATION",
    selection_generated_at: selection.generated_at,
    selection_fingerprint: `${selection.generated_at}:${selection.selected.map((org) => String(org.org_id)).sort().join(",")}`,
    selected_states: selection.states,
    summary: {
      organizations: organizations.length,
      fetched: totalFetched,
      accepted: totalEligible,
      rejected: totalFetched - totalEligible,
      would_insert: totalWouldInsert,
      would_update: organizations.reduce((sum, row) => sum + row.would_update, 0),
      exact_expected_public_increase: totalWouldInsert,
      missing_links: organizations.reduce((sum, row) => sum + row.missing_links, 0),
      missing_photos: organizations.reduce((sum, row) => sum + row.missing_photos, 0),
      invalid_states: organizations.reduce((sum, row) => sum + row.invalid_states, 0),
      pending_or_unavailable: organizations.reduce((sum, row) => sum + row.pending_or_unavailable, 0),
      potential_duplicates: organizations.reduce((sum, row) => sum + row.potential_duplicate_count, 0) + crossRosterDuplicateCount,
      shelter_ambiguities_or_conflicts: organizations.filter((row) => ["ambiguous", "conflict"].includes(row.shelter.action)).length,
      photo_coverage_pct: totalFetched ? Math.round((totalFetched - organizations.reduce((sum, row) => sum + row.missing_photos, 0)) / totalFetched * 10000) / 100 : 0,
      adoption_destination_coverage_pct: totalFetched ? Math.round((totalFetched - organizations.reduce((sum, row) => sum + row.missing_links, 0)) / totalFetched * 10000) / 100 : 0,
      publication_ready_pct: totalFetched ? Math.round(totalEligible / totalFetched * 10000) / 100 : 0,
    },
    rejection_reasons: aggregateReasons,
    cross_roster_duplicate_count: crossRosterDuplicateCount,
    by_state: stateRows,
    organizations,
  };
}

async function runDryRun({ selection, env = process.env, now = Date.now(), createDbClient = createClient, fetchRoster = fetchDogsForRescue, outputPath = OUTPUT, inspectOnly = false } = {}) {
  const selectionInfo = validateSelection(selection, { now });
  const authorization = verifyRescueGroupsAuthorization(env, selectionInfo.organizationIds, now, "dry-run");
  const databaseKey = inspectOnly ? "INVENTORY_READ_KEY" : "SUPABASE_SERVICE_ROLE_KEY";
  for (const key of ["RESCUEGROUPS_API_KEY", "VITE_SUPABASE_URL", databaseKey]) {
    if (!env[key]) fail(`missing_configuration_${key.toLowerCase()}`);
  }
  const privatePath = assertPrivateOutput(outputPath);
  const maxRequests = Number(env.RG_PILOT_DRY_RUN_MAX_REQUESTS || MAX_DRY_RUN_REQUESTS);
  const maxRuntimeMs = Number(env.RG_PILOT_DRY_RUN_MAX_RUNTIME_MS || MAX_DRY_RUN_RUNTIME_MS);
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > MAX_DRY_RUN_REQUESTS) fail("invalid_dry_run_request_limit");
  if (!Number.isSafeInteger(maxRuntimeMs) || maxRuntimeMs < 1 || maxRuntimeMs > 5 * 60_000) fail("invalid_dry_run_runtime_limit");
  const startedAt = Date.now();
  const originalFetch = global.fetch;
  const boundedFetch = createBoundedFetch(originalFetch, { maxRequests, maxRuntimeMs, startedAt });
  global.fetch = boundedFetch;
  try {
    const client = createDbClient(env.VITE_SUPABASE_URL, env[databaseKey], {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: boundedFetch },
    });
    const { data: shelters, error: shelterError } = await client.from("shelters").select("id,name,city,state,rescuegroups_org_id");
    if (shelterError) fail("shelter_read_failed");

    const fetched = [];
    const allIds = [];
    for (const organization of selection.selected) {
      const source = {
        name: organization.name,
        city: organization.organization_city || organization.city || null,
        state: organization.state,
        rescueGroupsOrgId: organization.org_id,
        ingestionSourceId: "dry-run-simulation-only",
        ingestionSourceState: {
          id: "dry-run-simulation-only",
          source_type: "rescuegroups",
          external_org_id: organization.org_id,
          enabled: true,
          publication_eligible: true,
          last_successful_sync_at: new Date(now).toISOString(),
        },
      };
      const consoleMethods = ["log", "info", "warn", "error"];
      const previousMethods = Object.fromEntries(consoleMethods.map((method) => [method, console[method]]));
      let result;
      try {
        for (const method of consoleMethods) console[method] = () => {};
        result = await fetchRoster(source);
      } finally {
        for (const method of consoleMethods) console[method] = previousMethods[method];
      }
      if (!result || !Array.isArray(result.dogs) || !result.roster?.complete) fail("incomplete_roster_unverified");
      allIds.push(...result.dogs.map((dog) => String(dog.rescuegroups_id)));
      fetched.push({ organization, dogs: result.dogs });
    }

    const uniqueIds = [...new Set(allIds)];
    const { data: existingDogs, error: existingError } = uniqueIds.length
      ? await client.from("dogs").select("id,rescuegroups_id,rescuegroups_org_id,source,external_id,adoptable,availability_status").in("rescuegroups_id", uniqueIds)
      : { data: [], error: null };
    if (existingError) fail("existing_dog_read_failed");
    const report = buildReport(selection, fetched, shelters || [], existingDogs || [], new Date(now));
    if (report.summary.potential_duplicates > 0 || report.summary.shelter_ambiguities_or_conflicts > 0) fail("dry_run_collision_or_shelter_safety_gate_failed");
    if (report.summary.exact_expected_public_increase > MAX_CANDIDATE_DOGS) fail("dry_run_candidate_limit_exceeded");
    report.diagnostics = { request_count: boundedFetch.getRequestCount(), elapsed_ms: Date.now() - startedAt, maximum_requests: maxRequests, maximum_runtime_ms: maxRuntimeMs };
    // The scheduled worker keeps rows in memory only. Never return a
    // source-management qualification artifact from this path.
    if (inspectOnly) return { fetched, existingDogs, diagnostics: report.diagnostics };
    fs.mkdirSync(path.dirname(privatePath), { recursive: true });
    fs.writeFileSync(privatePath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(privatePath, 0o600);
    return { report, authorizationReference: authorization.authorizationId, outputPath: privatePath };
  } finally {
    global.fetch = originalFetch;
  }
}

async function main() {
  const selection = JSON.parse(fs.readFileSync(INPUT, "utf8"));
  const result = await runDryRun({ selection });
  console.log(JSON.stringify({ summary: result.report.summary, rejection_reasons: result.report.rejection_reasons, by_state: result.report.by_state, report: "private_aggregate_only" }, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ dry_run: "failed_or_unverified", code: String(error?.code || "unexpected_error").slice(0, 80) }));
    process.exitCode = 1;
  });
}

module.exports = { assertPrivateOutput, authorizationLifecycleExpiresAt, buildReport, classifyShelter, createBoundedFetch, runDryRun, validateSelection, verifyRescueGroupsAuthorization };

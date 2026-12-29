// Operator-only, read-only qualification. Raw responses never leave memory.
import { createHmac } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createClient } from "@supabase/supabase-js";
import { analyze } from "./discover-rescuegroups-pilot.cjs";
import { candidateIdentityIssues, selectOrganizations } from "./select-rescuegroups-pilot.cjs";
import { buildReport, classifyShelter, validateSelection, verifyRescueGroupsAuthorization } from "./dry-run-rescuegroups-pilot.cjs";
import { validateQualificationReport } from "./manage-rescuegroups-pilot.cjs";
import { fetchCompleteRescueGroupsRoster } from "./rescuegroups-roster.cjs";
import { buildRequestBody, fetchDogsForRescue } from "../sync-rescuegroups-dogs.cjs";
import { isPubliclyVisibleDog } from "../src/lib/dogVisibility.js";
import { gapOrder, measureGains, readAll, trustedFetch } from "./inventoryAgent.mjs";
import { DAY, probeBudget, verifyListing } from "./inventoryProviders.mjs";
import { fetchPublicInventorySnapshot } from "./publicCoverageInventory.mjs";
import { buildNationwideCoverageReport } from "./nationwideCoverageReport.mjs";
import { getEnrichmentEligibilityReason } from "./enrich-dogs-ai.cjs";

const endpoint = "https://api.rescuegroups.org/v5/public/animals/search/available/dogs";
const normalize = value => String(value || "").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]/g, "");
const fail = reason => { throw Error(reason); };

export function checkScope(policy, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 2 || new Set(ids).size !== ids.length ||
      ids.some(id => typeof id !== "string" || !/^[1-9]\d*$/.test(id))) fail("invalid_scope");
  if (policy?.terms !== "2026-11-24" || policy.reviewed !== true || policy.identityReadComplete !== true)
    fail("review_required");
  for (const action of ["discovery", "dry-run"])
    verifyRescueGroupsAuthorization(policy.authorization || {}, ids, Date.now(), action);
}

export function chooseCoverage(snapshot, report) {
  try {
    gapOrder(report, Date.now());
    if (report.verification.candidate_query_rows === snapshot.query_rows &&
        report.verification.public_dog_rows === snapshot.public_dogs.length &&
        report.nationwide_coverage.public_dogs === snapshot.public_dogs.length &&
        report.nationwide_coverage.state_inventory.every(s =>
          snapshot.public_dogs.filter(d => d.placement_state === s.state).length === s.public_dogs)) return report;
  } catch { /* Replace invalid, expired or incompatible evidence from the live anonymous snapshot. */ }
  const dogs = snapshot.public_dogs;
  return buildNationwideCoverageReport({
    candidateRows: snapshot.candidate_rows, publicDogs: dogs, queryRows: snapshot.query_rows,
    referenceTimestamp: snapshot.reference_timestamp,
    enrichmentEligibility: Object.fromEntries(dogs.map(d => [String(d.id), getEnrichmentEligibilityReason(d)]))
  });
}

function grantIssue(org, grant) {
  if (!grant || grant.display !== true || grant.images !== true || grant.probe !== true ||
      typeof grant.evidence !== "string" || !grant.evidence.trim() ||
      ![grant.imageOrigins, grant.adoptionOrigins].every(list => Array.isArray(list) && list.length &&
        list.every(origin => /^https:\/\/[a-z0-9.-]+$/.test(origin)))) return "listing_rights_unverified";
  if (org.state !== grant.placement) return "placement_unverified";
  if (!/^https:\/\//.test(grant.website) || org.organization_url !== grant.website) return "website_mismatch";
  return null;
}

function collisionKeys(rows) {
  const seen = new Set(), repeated = new Set();
  for (const row of rows) {
    for (const key of [row.rescuegroups_id, row.photo_url, row.adoption_url].filter(Boolean)) {
      if (seen.has(key)) repeated.add(key);
      seen.add(key);
    }
  }
  return repeated;
}

export function listingIssue(dog, org, known, repeated) {
  if (!dog.rescuegroups_id || dog.rescuegroups_id !== dog.external_id ||
      dog.rescuegroups_org_id !== org.org_id || dog.shelter_name !== org.name) return "identity_mismatch";
  if ([dog.rescuegroups_id, dog.adoption_url, dog.photo_url].some(v => known.has(v))) return "existing_duplicate";
  if ([dog.rescuegroups_id, dog.adoption_url, dog.photo_url].some(v => repeated.has(v))) return "roster_duplicate";
  if (dog._publicationFilterReason || !isPubliclyVisibleDog(dog) || !dog.description ||
      dog.adoptable !== true || dog.adoption_pending || dog.availability_status !== "available") return "publication_filter";
  if (dog._sourceLocationStatus !== "resolved" || dog.source_location_state !== org.state ||
      dog.placement_state !== org.state) return "placement_unverified";
  return null;
}

async function discover(ids, env, policy, request, known, save, state) {
  const post = trustedFetch(endpoint, request, 20, "POST");
  const deadline = Date.now() + 120000;
  const rosters = new Map();
  const organizations = [];
  let requests = 0, remaining = 250;
  for (const id of ids) {
    const roster = await fetchCompleteRescueGroupsRoster({
      apiUrl: endpoint, apiKey: env.RESCUEGROUPS_API_KEY, orgId: id,
      buildRequestBody: () => buildRequestBody({ rescueGroupsOrgId: id, publicationEligible: false }),
      maxPages: 3, maxAttempts: 1,
      fetchImpl: async (url, init) => {
        if (requests) await delay(1000);
        checkScope(policy, [id]);
        if (Date.now() >= deadline) fail("discovery_timeout");
        state.providerRequests ??= 0;
        if (state.providerRequests >= 20) fail("discovery_budget");
        state.providerRequests++;
        save("state", state);
        requests++;
        const response = await post(url, { ...init, signal: AbortSignal.any([init.signal, AbortSignal.timeout(deadline - Date.now())]) });
        if (!response.ok) fail("provider_http_" + response.status);
        const data = await response.json();
        if (data?.meta?.count > remaining || data?.data?.length > remaining) fail("raw_roster_limit");
        return Response.json(data);
      }
    });
    if (!roster.count || roster.count > remaining) fail("empty_or_oversize_roster");
    remaining -= roster.count;
    const directory = roster.included.filter(row => ["orgs", "organizations"].includes(row.type) && String(row.id) === id);
    if (!directory.length || directory.some(({ attributes: a }) => !a?.name || !a.city || !a.state ||
        ["name", "city", "state", "url", "website", "adoptionUrl"].some(k => a[k] !== directory[0].attributes[k])))
      fail("directory_identity_unverified");
    const feed = { pages: 1, fetchedCount: roster.count, inMemoryPages: [{ data: roster.animals, included: roster.included }] };
    const result = await analyze(feed, { map: known });
    const [org] = result.organizations;
    if (result.organizations.length !== 1 || org.org_id !== id || org.dog_count !== roster.count ||
        org.state_basis !== "organization_directory") fail("directory_scope_mismatch");
    organizations.push({ ...org, roster_pages: roster.pages });
    rosters.set(id, roster);
  }
  const discovery = { generated_at: new Date().toISOString(), discovery: {
    status: "complete", scope: "requested_organizations", ids, requests, raw: 250 - remaining
  }, organizations };
  save("discovery", discovery);
  return { discovery, rosters };
}

async function mapRoster(org, roster) {
  const source = { name: org.name, state: org.state, city: org.organization_city, rescueGroupsOrgId: org.org_id,
    publicationEligible: false, ingestionSourceId: "dry-run-simulation-only",
    ingestionSourceState: { id: "dry-run-simulation-only", source_type: "rescuegroups", enabled: true,
      publication_eligible: true, external_org_id: org.org_id, last_successful_sync_at: new Date().toISOString() } };
  const { dogs } = await fetchDogsForRescue(source, async () => roster);
  if (dogs.length !== roster.count || dogs.some(d => !roster.authoritativeIds.has(d.rescuegroups_id)))
    fail("incomplete_mapped_roster");
  return dogs;
}

// Runs are ordered newest first. A failed attempt between successes breaks the pair.
export function checkObservations(runs, source, selection, intervalMinutes, started) {
  if (!Number.isSafeInteger(intervalMinutes) || intervalMinutes <= 0) fail("observation_interval_required");
  if (runs?.length !== 2) fail("two_observations_required");
  const count = selection.selected[0].dog_count;
  for (const run of runs) {
    const start = Date.parse(run.started_at), end = Date.parse(run.finished_at);
    if (!(Date.parse(selection.generated_at) <= start && start < end && end <= started) ||
        run.status !== "success" || run.fetched_count !== count || run.filtered_count !== count ||
        [run.failed_count, run.inserted_count, run.updated_count, run.stale_marked_count].some(value => value !== 0))
      fail("observation_evidence_mismatch");
  }
  if (source.last_sync_status !== "success" ||
      Date.parse(runs[0].started_at) !== Date.parse(source.last_sync_attempt_at) ||
      Date.parse(runs[0].finished_at) !== Date.parse(source.last_successful_sync_at)) fail("latest_attempt_mismatch");
  const elapsed = Date.parse(runs[0].started_at) - Date.parse(runs[1].finished_at);
  if (elapsed < intervalMinutes * 60000) fail("observation_interval_pending");
  return { runs, minimum_minutes: intervalMinutes, elapsed_ms: elapsed };
}

async function checkStaging(db, source, selection, intervalMinutes, started) {
  const { data, error } = await db.from("ingestion_runs")
    .select("started_at,finished_at,status,fetched_count,filtered_count,failed_count,inserted_count,updated_count,stale_marked_count")
    .eq("ingestion_source_id", source.id).order("started_at", { ascending: false }).limit(2);
  if (error) fail("observation_read_failed");
  return checkObservations(data, source, selection, intervalMinutes, started);
}

export function rank(rows) {
  return [...rows].sort((a,b) => b.gains.suitable - a.gains.suitable || b.verified - a.verified ||
    b.gains.strong - a.gains.strong || b.score - a.score || a.org_id.localeCompare(b.org_id));
}

export async function qualify({ ids, env, policy, coverage, save, state, request = fetch, probes = probeBudget(), previous, intervalMinutes, inspect = false }) {
  checkScope(policy, ids);
  if (inspect && (!previous || ids.length !== 1)) fail("invalid_inspection_scope");
  for (const key of ["VITE_SUPABASE_URL", "VITE_SUPABASE_ANON_KEY", "RESCUEGROUPS_API_KEY", "SUPABASE_SERVICE_ROLE_KEY"])
    if (!env[key]) fail("missing_configuration_" + key.toLowerCase());
  const base = new URL(env.VITE_SUPABASE_URL);
  if (base.protocol !== "https:" || base.username || base.password || base.pathname !== "/") fail("database_origin");
  const get = trustedFetch(new URL("/rest/v1/", base), request, 32, "GET");
  const client = key => createClient(base.origin, key, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: get } });
  const db = client(env.SUPABASE_SERVICE_ROLE_KEY);
  const stage = name => { state.stage = name; save("state", state); };
  stage("coverage");
  const snapshot = await fetchPublicInventorySnapshot({ client: client(env.VITE_SUPABASE_ANON_KEY) });
  const baseline = chooseCoverage(snapshot, coverage);
  const preferredStates = gapOrder(baseline, Date.now());
  save("coverage", baseline);
  stage("identity_snapshot");
  const registry = (await readAll(db, "ingestion_sources", "id,source_type,external_org_id,display_name,shelter_id,enabled,publication_eligible,disabled_reason,last_sync_status,last_sync_attempt_at,last_successful_sync_at"))
    .filter(row => row.source_type === "rescuegroups");
  const known = new Map(registry.map(row => [String(row.external_org_id), row]));
  if (known.size !== registry.length) fail("ambiguous_registry");
  const shelters = await readAll(db, "shelters", "id,name,city,state,website,rescuegroups_org_id");
  const existing = await readAll(db, "dogs", "id,source,shelter_id,ingestion_source_id,rescuegroups_id,rescuegroups_org_id,external_id,adoption_url,photo_url");
  const identities = new Set(existing.flatMap(row => [row.rescuegroups_id, row.adoption_url, row.photo_url,
    String(row.source).toLowerCase() === "rescuegroups" && row.external_id]).filter(Boolean).map(String));
  stage("discovery");
  const { discovery, rosters } = await discover(ids, env, policy, request, known, save, state);
  const groups = await Promise.all(discovery.organizations.map(async org =>
    ({ org, dogs: await mapRoster(org, rosters.get(org.org_id)) })));
  const repeated = collisionKeys(groups.flatMap(group => group.dogs));
  const issues = candidateIdentityIssues(discovery.organizations);
  const rows = [];
  for (const [index, { org, dogs }] of groups.entries()) {
    const id = org.org_id;
    stage("select_" + id);
    const grant = policy.organizations?.[id];
    const shelter = classifyShelter(org, shelters);
    const reasons = [...org.rejection_reasons];
    if (Object.values(issues[index]).some(Boolean)) reasons.push("ambiguous_directory");
    const row = { org_id: id, state: org.state, score: org.score, raw: dogs.length, shelter: shelter.action,
      aligned: dogs.filter(d => d._sourceLocationStatus === "resolved" && d.source_location_state === org.state).length,
      verified: 0, withheld: {}, gains: { suitable: 0, strong: 0, underserved: 0 }, reasons };
    rows.push(row);
    let selection;
    if (previous && ids.length === 1) {
      validateSelection(previous);
      const old = previous.selected[0], source = known.get(id);
      const match = shelters.find(s => s.id === source?.shelter_id);
      if (previous.selected.length !== 1 || !source || !match || source.publication_eligible !== false ||
          source.enabled !== true || source.disabled_reason !== "Controlled multistate pilot: observing rosters without dog writes" ||
          source.display_name !== org.name || shelter.action !== "match_by_org_id" || shelter.shelter_id !== match.id ||
          match.website !== org.organization_url || match.name !== org.name || match.state !== org.state || match.city !== org.organization_city ||
          ["org_id", "name", "state", "organization_city", "organization_url"].some(k => old[k] !== org[k]))
        fail("staged_identity_changed");
      if (existing.some(d => d.ingestion_source_id === source.id || d.shelter_id === match.id ||
          String(d.rescuegroups_org_id) === id)) fail("private_inventory_exposure");
      row.selected_roster = old.dog_count;
      if (!inspect) {
        if (old.dog_count !== org.dog_count) fail("staged_roster_changed");
        stage("observations_" + id);
        save("observations", await checkStaging(db, source, previous, intervalMinutes, state.proofWindow ?? Date.now()));
      }
      selection = previous;
    } else {
      if (org.already_known || registry.some(s => normalize(s.display_name) === normalize(org.name))) reasons.push("existing_source");
      if (shelter.action !== "create" || shelters.some(s => normalize(s.name) === normalize(org.name))) reasons.push("shelter_conflict");
      selection = selectOrganizations({ ...discovery, organizations: [org] }, baseline, { maxOrganizations: 1, preferredStates });
      if (!selection.selected.length && !reasons.length) reasons.push("state_not_zero_or_thin");
    }
    const rights = grantIssue(org, grant);
    if (rights) reasons.push(rights);
    const filters = dogs.map(d => listingIssue(d, org, identities, repeated));
    if (filters.every(reason => reason === "roster_duplicate")) reasons.push("shared_identifiers_or_media");
    if (filters.includes("existing_duplicate") || filters.includes("identity_mismatch")) reasons.push("identity_conflict");
    if (!inspect && !reasons.length) {
      // Keep the original selection clock across retries. Never renew a proof by replay.
      state.selections ??= {};
      const original = state.selections[id];
      if (original && (original.coverage_report_generated_at !== selection.coverage_report_generated_at ||
          JSON.stringify(original.selected) !== JSON.stringify(selection.selected))) fail("selection_changed");
      selection = original || selection;
      validateSelection(selection);
      state.selections[id] = selection;
      save(id + "-selection", selection);
    }
    state.proofWindow ??= Date.now();
    stage("verify_" + id);
    const screened = [], candidates = [];
    for (const [i, dog] of dogs.entries()) {
      let reason = filters[i] || reasons[0];
      if (!reason) {
        checkScope(policy, [id]);
        const token = createHmac("sha256", env.RESCUEGROUPS_API_KEY).update(JSON.stringify([
          id, grant, dog.rescuegroups_id, dog.name, dog.adoption_url, dog.photo_url, dog.shelter_website,
          dog.source_updated_at, dog.description, dog.source_location_state
        ])).digest("hex");
        let verdict = state.proofs[token];
        if (!verdict) {
          verdict = await verifyListing(dog, grant, probes.get);
          state.proofs[token] = verdict;
          save("state", state);
        }
        if (verdict === "verified") candidates.push({ ...dog, id: "trial-" + dog.external_id });
        else reason = verdict;
      }
      if (reason) row.withheld[reason] = (row.withheld[reason] || 0) + 1;
      screened.push({ ...dog, _publicationFilterReason: reason });
    }
    row.verified = candidates.length;
    if (!row.verified && !reasons.length) reasons.push("no_verified_listings");
    if (reasons.length) continue;
    stage("measure_" + id);
    row.gains = measureGains(snapshot.public_dogs, candidates, baseline);
    checkScope(policy, [id]);
    validateSelection(selection);
    gapOrder(baseline, Date.now());
    if (state.started > Date.now() || Date.now() - state.started >= DAY) fail("checkpoint_expired");
    if (inspect) {
      reasons.push("inspection_only");
      if (row.selected_roster !== row.raw) reasons.push("staged_roster_changed");
    } else {
      const report = buildReport(selection, [{ organization: org, dogs: screened }], shelters, existing);
      validateQualificationReport(report, selection, selection.selected);
      save(id + "-qualification", report);
    }
    if (row.verified < 25) reasons.push("below_25_dogs");
    if (row.gains.suitable < 60) reasons.push("below_60_scenarios");
  }
  const report = { generated_at: new Date().toISOString(), mode: inspect ? "inspection_only" : "read_only", baseline: snapshot.public_dogs.length,
    coverage_at: baseline.verification.reference_timestamp, identity_rows: existing.length,
    provider_requests: state.providerRequests, public_requests: probes.calls(), candidates: rank(rows) };
  save("ranked", report);
  stage("complete");
  return report;
}

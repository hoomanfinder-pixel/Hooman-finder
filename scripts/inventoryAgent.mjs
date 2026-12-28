import { createHmac } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { runDiscovery, parseOptions } from "./discover-rescuegroups-pilot.cjs";
import { selectOrganizations, candidateIdentityIssues } from "./select-rescuegroups-pilot.cjs";
import { runDryRun, verifyRescueGroupsAuthorization } from "./dry-run-rescuegroups-pilot.cjs";
import { fetchCompleteRescueGroupsRoster } from "./rescuegroups-roster.cjs";
import { fetchDogsForRescue } from "../sync-rescuegroups-dogs.cjs";
import { getCoverageReportRevisions, isValidAggregateCoverageReport } from "./nationwideCoverageReport.mjs";
import { fetchPublicInventorySnapshot } from "./publicCoverageInventory.mjs";
import { buildRealisticMatchProfiles } from "./realistic-match-profiles.mjs";
import { computeRankedMatches } from "../src/lib/matchingLogic.js";
import { filterDogItems } from "../src/lib/dogListFilters.js";
import { isPubliclyVisibleDog } from "../src/lib/dogVisibility.js";
import { readBoundedBody } from "./shelter-logo-validator.cjs";
import { DAY, verifyListing } from "./inventoryProviders.mjs";

const profiles = buildRealisticMatchProfiles();
const clean = name => String(name || "").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]/g, "");
const fail = reason => { throw Error(reason); };

export function gapOrder(report, now) {
  const stamp = Date.parse(report?.verification?.reference_timestamp);
  if (!isValidAggregateCoverageReport(report) || stamp > now || now - stamp > DAY ||
      Object.entries(getCoverageReportRevisions()).some(([key, value]) => report[key] !== value) ||
      !Array.isArray(report.realistic_matching.underserved_adopter_scenarios) ||
      report.realistic_matching.profiles !== profiles.length) fail("coverage");
  const states = report.nationwide_coverage.state_inventory;
  for (const row of states) {
    if (row.scenario_count !== profiles.length || !Number.isSafeInteger(row.public_dogs) || row.public_dogs < 0 ||
        !Number.isInteger(row.scenarios_without_suitable_matches) || row.scenarios_without_suitable_matches < 0 ||
        row.scenarios_without_suitable_matches > profiles.length) fail("coverage");
  }
  if (states.reduce((n, s) => n + s.public_dogs, 0) > report.nationwide_coverage.public_dogs) fail("coverage");
  return [...states].sort((a,b) => b.scenarios_without_suitable_matches - a.scenarios_without_suitable_matches ||
    a.public_dogs - b.public_dogs || a.state.localeCompare(b.state)).map(s => s.state);
}

// Same production tiers, scenarios and state filter as nationwideCoverageReport.
// Compare both populations on one snapshot. No new traits are imputed.
export function measureGains(current, candidates, coverage) {
  const totals = { suitable: 0, strong: 0, underserved: 0 };
  const underserved = new Set(coverage.realistic_matching.underserved_adopter_scenarios.map(s => s.adopter_scenario));
  const states = [...new Set(candidates.map(dog => dog.placement_state))];
  const counters = new Map(states.map(state => [state, { missing: 0, strong: 0 }]));
  const combined = [...current, ...candidates];
  for (const profile of profiles) {
    const before = computeRankedMatches(current, profile.answers);
    const after = computeRankedMatches(combined, profile.answers);
    for (const state of states) {
      const tiers = rows => filterDogItems(rows, { stateFilter: state }, item => item.dog)
        .map(item => item.breakdown?.tierLabel);
      const a = tiers(before), b = tiers(after);
      const suitable = labels => labels.some(label => ["Good potential fit", "Strong potential fit"].includes(label));
      if (!suitable(a)) {
        counters.get(state).missing++;
        if (suitable(b)) {
          totals.suitable++;
          if (underserved.has(profile.archetype)) totals.underserved++;
        }
      }
      if (!a.includes("Strong potential fit")) {
        counters.get(state).strong++;
        if (b.includes("Strong potential fit")) totals.strong++;
      }
    }
  }
  for (const [state, counts] of counters) {
    const base = coverage.nationwide_coverage.state_inventory.find(row => row.state === state);
    if (counts.missing !== base.scenarios_without_suitable_matches ||
        counts.strong !== base.scenarios_without_strong_matches) fail("snapshot_changed");
  }
  return totals;
}

export function pick(discovery, coverage, policies, history, hash, now, shelters, registry) {
  const preferredStates = gapOrder(coverage, now);
  // Break equal coverage gaps with source quality, not state spelling.
  const gaps = new Map(coverage.nationwide_coverage.state_inventory.map(row =>
    [row.state, row.scenarios_without_suitable_matches + "/" + row.public_dogs]));
  const priority = new Map(preferredStates.map(state =>
    [state, preferredStates.findIndex(other => gaps.get(other) === gaps.get(state))]));
  const issues = candidateIdentityIssues(discovery.organizations);
  const existingNames = new Set([...shelters.map(s => s.name), ...registry.map(s => s.display_name)].map(clean));
  const existingIds = new Set(shelters.map(s => String(s.rescuegroups_org_id)));
  const counts = { rejected: 0, deferred: 0, scope: 0, eligible: 0 };
  const organizations = discovery.organizations.map((org, i) => {
    const key = hash(org.org_id);
    const permission = policies[org.org_id];
    let reason;
    if (org.already_known || existingIds.has(org.org_id) || existingNames.has(clean(org.name)) ||
        !/^\d+$/.test(org.org_id) || !clean(org.name) || issues[i].duplicate_name_and_state ||
        issues[i].duplicate_org_id || !org.qualified || org.state_basis !== "organization_directory" ||
        !Number.isSafeInteger(org.dog_count) || org.dog_count > 250) reason = "rejected";
    else if (!permission || permission.placement !== org.state) reason = "scope";
    else if (history[key]?.until > now && !["scope", "rejected"].includes(history[key].status)) reason = "deferred";
    counts[reason || "eligible"]++;
    if (reason && reason !== "deferred") history[key] = { status: reason, until: now + 14 * DAY };
    // Reserve the entire roster including rows likely to be filtered.
    return { ...org, qualified: !reason, estimated_publishable_dogs: org.dog_count };
  });
  return { selection: selectOrganizations({ ...discovery, organizations }, coverage,
    { preferredStates, coveragePriority: priority, now }), counts };
}

export async function readAll(client, table, fields) {
  const result = [];
  let expected;
  for (let start = 0; start < 10000; start += 1000) {
    const { data, error, count } = await client.from(table).select(fields, { count: "exact" })
      .order("id").range(start, start + 999);
    if (error || !Array.isArray(data) || !Number.isSafeInteger(count) || count < 0 ||
        count > 10000 || (expected !== undefined && expected !== count)) fail("identity_snapshot");
    expected = count;
    result.push(...data);
    if (result.length === count && new Set(result.map(row => row.id)).size === count) return result;
    if (data.length !== 1000) break;
  }
  fail("identity_snapshot");
}

export function trustedFetch(base, request, limit, method) {
  let count = 0;
  const site = new URL(base);
  return async (input, options = {}) => {
    const target = new URL(input);
    if (++count > limit || target.protocol !== "https:" || target.origin !== site.origin ||
        !target.pathname.startsWith(site.pathname) || (options.method || "GET").toUpperCase() !== method) fail("request_scope");
    const timeout = AbortSignal.timeout(15000);
    const response = await request(input, { ...options, redirect: "error",
      signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout });
    if (!response.body) return response;
    const body = await readBoundedBody(response, 12000000);
    return new Response(body, { status: response.status, headers: response.headers });
  };
}

export async function rehearse({ coverage, policy, history, get, env, request, now = Date.now() }) {
  const preferred = gapOrder(coverage, now);
  if (typeof request !== "function" || !policy || policy.terms !== "2026-11-24" || policy.reviewed !== true ||
      policy.identityReadComplete !== true || !env.INVENTORY_READ_KEY || !env.VITE_SUPABASE_ANON_KEY ||
      !env.RESCUEGROUPS_API_KEY || !env.VITE_SUPABASE_URL || !env.INVENTORY_HISTORY_KEY ||
      env.INVENTORY_HISTORY_KEY.length < 32) return { status: "permission_required" };
  const authorization = policy.authorization || {};
  const max = policy.maxRequests;
  if (!Number.isInteger(max) || max < 1 || max > 192) fail("request_scope");
  verifyRescueGroupsAuthorization(authorization, ["*"], now, "discovery");
  const hash = value => createHmac("sha256", env.INVENTORY_HISTORY_KEY).update("rg:" + value).digest("hex");
  const dbFetch = trustedFetch(new URL("/rest/v1/", env.VITE_SUPABASE_URL), request, 32, "GET");
  const db = key => createClient(env.VITE_SUPABASE_URL, key, {
    auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: dbFetch }
  });
  const reader = db(env.INVENTORY_READ_KEY);
  const registry = await readAll(reader, "ingestion_sources", "id,source_type,external_org_id,display_name");
  const shelters = await readAll(reader, "shelters", "id,name,city,state,rescuegroups_org_id");
  const rg = registry.filter(s => s.source_type === "rescuegroups");
  const map = new Map(rg.map(row => [String(row.external_org_id), row]));
  if (map.size !== rg.length) fail("identity_snapshot");
  const base = "https://api.rescuegroups.org/v5/public/animals/search/available/dogs";
  const feedRequest = trustedFetch(base, request, max, "GET");
  const { report } = await runDiscovery({
    apiKey: env.RESCUEGROUPS_API_KEY, env: authorization,
    fetchImpl: (url, init) => {
      verifyRescueGroupsAuthorization(authorization, ["*"], Date.now(), "discovery");
      return feedRequest(url, init);
    },
    readKnownSources: async () => ({ map, duplicateExternalOrgIds: 0 }),
    config: { ...parseOptions({}), strictPagination: true, maxRuntimeMs: 210000,
      maxRequests: max, requestIntervalMs: 1000, maxRetryAfterMs: 15000 }
  });
  const allowed = Object.create(null);
  for (const [id, grant] of Object.entries(policy.organizations || {})) {
    if (!/^\d+$/.test(id) || grant?.display !== true || grant.images !== true || grant.probe !== true ||
        typeof grant.evidence !== "string" || !grant.evidence.trim() || !preferred.includes(grant.placement) ||
        !Array.isArray(grant.adoptionOrigins) || !Array.isArray(grant.imageOrigins) || !grant.website) continue;
    try {
      verifyRescueGroupsAuthorization(authorization, [id], Date.now(), "dry-run");
      allowed[id] = grant;
    } catch { /* No fallback from discovery to organization permission. */ }
  }
  const { selection, counts } = pick(report, coverage, allowed, history, hash, Date.now(), shelters, registry);
  const summary = { ...counts, discovered: report.organizations.length, requests: report.discovery.requests,
    selected: selection.selected.length, states: selection.states };
  if (!selection.selected.length) return { ...summary, status: "no_selection" };
  const ids = await readAll(reader, "dogs", "id,source,rescuegroups_id,external_id,adoption_url,photo_url");
  const known = new Set(ids.flatMap(row => [row.rescuegroups_id, String(row.source).toLowerCase() === "rescuegroups" && row.external_id,
    row.adoption_url, row.photo_url]).filter(Boolean).map(String));
  const remaining = max - summary.requests;
  if (remaining <= 0) fail("request_scope");
  const rosterFetch = trustedFetch(base, request, remaining, "POST");
  let size = 0;
  let consumed = 0;
  const deadline = Date.now() + 180000;
  const remember = (org, status) => {
    history[hash(org.org_id)] = { status, until: Date.now() + (status === "blocked" ? 28 : status === "candidate" ? 13 : 6) * DAY };
  };
  let fetched;
  try {
    const rehearsal = await runDryRun({ selection, inspectOnly: true,
      env: { ...authorization, VITE_SUPABASE_URL: env.VITE_SUPABASE_URL,
        INVENTORY_READ_KEY: env.INVENTORY_READ_KEY, RESCUEGROUPS_API_KEY: env.RESCUEGROUPS_API_KEY },
      createDbClient: () => reader,
      fetchRoster: source => fetchDogsForRescue(source, async opts => {
        const roster = await fetchCompleteRescueGroupsRoster({ ...opts, apiKey: env.RESCUEGROUPS_API_KEY,
          fetchImpl: async (url, init) => {
            await new Promise(resolve => setTimeout(resolve, 1000));
            verifyRescueGroupsAuthorization(authorization, [opts.orgId], Date.now(), "dry-run");
            if (Date.now() >= deadline) fail("runtime_limit");
            if (summary.requests >= max) fail("request_scope");
            summary.requests++;
            const response = await rosterFetch(url, init);
            if (response.ok) {
              const body = await response.json();
              if (body?.meta?.count > 250 - size || !Array.isArray(body?.data) ||
                  (consumed += body.data.length) > 250) fail("roster_size");
              return Response.json(body);
            }
            return response;
          }, maxPages: 3 });
        size += roster.count;
        if (!roster.count || size > 250) fail("roster_size");
        return roster;
      })
    });
    fetched = rehearsal.fetched;
  } catch (error) {
    const conflict = error.code === "dry_run_collision_or_shelter_safety_gate_failed";
    for (const org of selection.selected) remember(org, conflict ? "blocked" : "retry");
    return { ...summary, status: conflict ? "identity_conflict" : "unverified_roster" };
  }
  const candidates = [];
  const reasons = {};
  const all = fetched.flatMap(group => group.dogs);
  const links = new Set(), images = new Set();
  const duplicates = new Set();
  for (const row of all) {
    for (const [set, value] of [[links, row.adoption_url], [images, row.photo_url]]) {
      if (set.has(value)) duplicates.add(value);
      set.add(value);
    }
  }
  for (const { organization: org, dogs } of fetched) {
    const start = candidates.length;
    const deferredBefore = reasons.deferred;
    for (const dog of dogs) {
      verifyRescueGroupsAuthorization(authorization, [org.org_id], Date.now(), "dry-run");
      const identities = [dog.rescuegroups_id, dog.adoption_url, dog.photo_url];
      let reason;
      if (dog._publicationFilterReason || !isPubliclyVisibleDog(dog) || dog.rescuegroups_org_id !== org.org_id ||
          clean(dog.shelter_name) !== clean(org.name)) reason = "publication";
      else if (identities.some(id => known.has(String(id)) || duplicates.has(id))) reason = "duplicate";
      else reason = await verifyListing(dog, allowed[org.org_id], get);
      if (reason === "verified") candidates.push({ ...dog, id: "trial-" + dog.external_id });
      else reasons[reason] = (reasons[reason] || 0) + 1;
    }
    remember(org, candidates.length > start ? "candidate" : reasons.deferred !== deferredBefore ? "retry" : "blocked");
  }
  const snapshot = await fetchPublicInventorySnapshot({ client: db(env.VITE_SUPABASE_ANON_KEY) });
  if (snapshot.public_dogs.length !== coverage.nationwide_coverage.public_dogs) fail("snapshot_changed");
  for (const state of selection.states) {
    const actual = snapshot.public_dogs.filter(d => d.placement_state === state).length;
    if (actual !== coverage.nationwide_coverage.state_inventory.find(s => s.state === state).public_dogs) fail("snapshot_changed");
  }
  const gains = measureGains(snapshot.public_dogs, candidates, coverage);
  verifyRescueGroupsAuthorization(authorization, selection.selected.map(o => o.org_id), Date.now(), "dry-run");
  return { ...summary, status: "rehearsed", fetched: size, withheld: reasons,
    net_new: candidates.length, gains, cohorts: selection.selected.map(org => ({
      reference: hash(org.org_id).slice(0, 12), state: org.state,
      eligible: candidates.filter(d => d.rescuegroups_org_id === org.org_id).length
    })) };
}

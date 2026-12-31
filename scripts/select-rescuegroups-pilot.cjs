// Coverage-driven, deterministic selection for manual review only. This script
// never registers/enables a source, fetches animals, or publishes inventory.

const fs = require("fs");
const os = require("os");
const path = require("path");

const DEFAULT_DISCOVERY_INPUT = path.join(process.cwd(), "reports", "rescuegroups-pilot-discovery.json");
const DEFAULT_OUTPUT = path.join(os.tmpdir(), `rescuegroups-pilot-selection-${process.pid}.json`);
const REPOSITORY_ROOT = process.cwd();
const US_STATES = ["AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "FL", "GA", "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY"];
const COVERAGE_STATE_CODES = new Set([...US_STATES, "DC"]);
const DEFAULTS = Object.freeze({ maxOrganizations: 2, maxCandidateDogs: 250, thinStateThreshold: 50, maxReportAgeDays: 7, preferredStates: ["GA", "AL", "OH", "NC"], dailyEnrichmentCap: 100, inputTokensPerDog: 4100, outputTokensPerDog: 900, inputPricePerMillion: 0.15, outputPricePerMillion: 0.60 });

function parsePositiveInteger(value, fallback, name, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) throw new Error(`${name} must be an integer from 1 to ${max}.`);
  return parsed;
}

function normalizeName(value) {
  return String(value || "").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]/g, "");
}

function stateCountsFromCoverage(report) {
  const counts = new Map(US_STATES.map((state) => [state, 0]));
  if (report?.verification?.status && report.verification.status !== "verified") throw new Error("Coverage evidence is unverified; missing states cannot be treated as zero inventory.");
  const inventoryCounts = report?.inventory?.state_counts;
  if (inventoryCounts && typeof inventoryCounts === "object" && !Array.isArray(inventoryCounts)) {
    let reportedTotal = 0;
    for (const [state, count] of Object.entries(inventoryCounts)) {
      const normalized = String(state).toUpperCase();
      if (!COVERAGE_STATE_CODES.has(normalized) || !Number.isFinite(Number(count)) || Number(count) < 0) throw new Error("Coverage report contains invalid state inventory evidence.");
      if (counts.has(normalized)) counts.set(normalized, Number(count));
      reportedTotal += Number(count);
    }
    if (!Number.isFinite(Number(report?.inventory?.public_dogs)) || reportedTotal !== Number(report.inventory.public_dogs)) throw new Error("Coverage state totals do not match the verified nationwide inventory count.");
  } else if (Array.isArray(report?.nationwide_coverage?.state_inventory)) {
    if (report?.verification?.status !== "verified") throw new Error("Coverage evidence is unverified; nationwide state inventory is unavailable.");
    const geographyRows = report.nationwide_coverage.state_inventory;
    const seen = new Set();
    for (const row of geographyRows) {
      const state = String(row.state || "").toUpperCase();
      const publicDogs = row.public_dogs;
      if (!counts.has(state) || seen.has(state) || !Number.isFinite(Number(publicDogs)) || Number(publicDogs) < 0) throw new Error("Coverage report contains invalid or duplicate state rows.");
      seen.add(state);
      counts.set(state, Number(publicDogs));
    }
    if (seen.size !== US_STATES.length) throw new Error("Coverage report does not contain all 50 states; zero coverage is unverified.");
  } else if (Array.isArray(report?.geography)) {
    if (report.geography.length !== US_STATES.length) throw new Error("Coverage geography is incomplete; zero coverage is unverified.");
    for (const row of report.geography) {
      const state = String(row.state || "").toUpperCase();
      if (!counts.has(state) || !Number.isFinite(Number(row.public_dogs)) || Number(row.public_dogs) < 0) throw new Error("Coverage report contains invalid state inventory evidence.");
      counts.set(state, Number(row.public_dogs));
    }
  } else {
    throw new Error("Coverage report must include inventory.state_counts or geography rows.");
  }
  return counts;
}

function reportTimestamp(report) {
  const value = report?.generated_at || report?.reference_timestamp || report?.snapshot_at || report?.verification?.reference_timestamp;
  const timestamp = Date.parse(value || "");
  if (!Number.isFinite(timestamp)) throw new Error("Coverage and discovery reports require a valid generated_at timestamp.");
  return timestamp;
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
    throw new Error("Selection reports must be written outside the public repository.");
  }
  return absolutePath;
}

function assertFreshReports(discovery, coverage, { now = Date.now(), maxReportAgeDays = DEFAULTS.maxReportAgeDays } = {}) {
  const maxAgeMs = maxReportAgeDays * 24 * 60 * 60 * 1000;
  for (const [name, report] of [["discovery", discovery], ["coverage", coverage]]) {
    const age = now - reportTimestamp(report);
    if (age < -5 * 60_000 || age > maxAgeMs) throw new Error(`${name} report is stale or from the future; selection is unverified.`);
  }
}

function candidateIdentityIssues(organizations) {
  const ids = new Map();
  const names = new Map();
  for (const org of organizations) {
    const id = String(org.org_id || "");
    const key = `${normalizeName(org.name)}:${String(org.state || "").toUpperCase()}`;
    ids.set(id, (ids.get(id) || 0) + 1);
    names.set(key, (names.get(key) || 0) + 1);
  }
  return organizations.map((org) => {
    const id = String(org.org_id || "");
    const key = `${normalizeName(org.name)}:${String(org.state || "").toUpperCase()}`;
    return {
      duplicate_org_id: !id || ids.get(id) > 1,
      duplicate_name_and_state: Boolean(normalizeName(org.name)) && names.get(key) > 1,
    };
  });
}

function validateCoverageStateCount(count) {
  if (!Number.isFinite(count) || count < 0) throw new Error("Invalid public dog count in coverage report.");
}

function selectOrganizations(discovery, coverage, options = {}) {
  const config = { ...DEFAULTS, ...options };
  const maxOrganizations = parsePositiveInteger(config.maxOrganizations, DEFAULTS.maxOrganizations, "maxOrganizations", 50);
  const maxCandidateDogs = parsePositiveInteger(config.maxCandidateDogs, DEFAULTS.maxCandidateDogs, "maxCandidateDogs", 10_000);
  const thinThreshold = parsePositiveInteger(config.thinStateThreshold, DEFAULTS.thinStateThreshold, "thinStateThreshold", 100_000);
  const maxAge = parsePositiveInteger(config.maxReportAgeDays, DEFAULTS.maxReportAgeDays, "maxReportAgeDays", 90);
  assertFreshReports(discovery, coverage, { now: config.now ?? Date.now(), maxReportAgeDays: maxAge });
  if (discovery.discovery?.status && discovery.discovery.status !== "complete") throw new Error("Discovery report is incomplete; selection is unverified.");
  if (!Array.isArray(discovery.organizations)) throw new Error("Discovery report has no complete organization list.");

  const stateCounts = stateCountsFromCoverage(coverage);
  for (const count of stateCounts.values()) validateCoverageStateCount(count);
  const zeroStates = US_STATES.filter((state) => stateCounts.get(state) === 0);
  const thinStates = US_STATES.filter((state) => stateCounts.get(state) > 0 && stateCounts.get(state) < thinThreshold);
  const preferredStates = (config.preferredStates || DEFAULTS.preferredStates).map((state) => String(state).toUpperCase());
  const preferredRank = config.coveragePriority ?? new Map(preferredStates.map((state, index) => [state, index]));
  const duplicateFlags = candidateIdentityIssues(discovery.organizations);
  const assessed = discovery.organizations.map((org, index) => {
    const identity = duplicateFlags[index];
    const targetTier = zeroStates.includes(org.state) ? 0 : thinStates.includes(org.state) ? 1 : null;
    const candidateDogs = Number(org.estimated_publishable_dogs);
    const qualityReasons = [...(org.rejection_reasons || [])];
    if (!org.qualified) qualityReasons.push("source_quality_thresholds_not_met");
    const explicitlyAllowedKnown = (config.allowKnownOrgIds || []).map(String).includes(String(org.org_id));
    if (org.already_known && !explicitlyAllowedKnown) qualityReasons.push("already_known_source");
    if (identity.duplicate_org_id) qualityReasons.push("duplicate_or_missing_organization_id");
    if (identity.duplicate_name_and_state) qualityReasons.push("ambiguous_duplicate_name_and_state");
    if (Number(org.identity_issue_count || 0) > 0) qualityReasons.push("animal_identity_issues");
    if (Number(org.duplicate_animal_count || 0) > 0) qualityReasons.push("duplicate_animals_across_sources");
    if (!Number.isFinite(candidateDogs) || candidateDogs < 1) qualityReasons.push("no_estimated_publishable_candidate_inventory");
    if (org.state_basis !== "organization_directory") qualityReasons.push("target_state_not_from_organization_directory");
    return { ...org, candidate_dogs: candidateDogs, target_tier: targetTier, preferred_rank: preferredRank.get(org.state) ?? Number.MAX_SAFE_INTEGER, manual_review_eligible: qualityReasons.length === 0 && targetTier !== null, manual_review_reasons: [...new Set(qualityReasons)] };
  });
  const candidates = assessed.filter((org) => org.manual_review_eligible)
    .sort((a, b) => a.target_tier - b.target_tier || a.preferred_rank - b.preferred_rank || b.score - a.score || b.candidate_dogs - a.candidate_dogs || String(a.org_id).localeCompare(String(b.org_id)));

  const selected = [];
  let projectedDogs = 0;
  while (selected.length < maxOrganizations) {
    const fits = org => !selected.includes(org) && projectedDogs + org.candidate_dogs <= maxCandidateDogs;
    const candidate = (config.coveragePriority && candidates.find(org => fits(org) &&
      !selected.some(source => source.state === org.state))) || candidates.find(fits);
    if (!candidate) break;
    selected.push(candidate);
    projectedDogs += candidate.candidate_dogs;
  }
  const selectedIds = new Set(selected.map((org) => String(org.org_id)));
  const rejected = discovery.organizations.filter((org) => !selectedIds.has(String(org.org_id))).map((org) => {
    const found = assessed.find((candidate) => String(candidate.org_id) === String(org.org_id));
    const reasons = found?.manual_review_reasons?.length ? found.manual_review_reasons : [
      found?.target_tier === null ? "state_not_zero_or_thin" : "source_or_dog_limit_reached",
    ];
    return { org_id: org.org_id, state: org.state, qualification_status: org.qualification_status || (org.qualified ? "qualified_for_manual_review" : "not_qualified"), reasons };
  });
  const dailyCap = parsePositiveInteger(config.dailyEnrichmentCap, 100, "dailyEnrichmentCap", 100);
  const inputTokens = projectedDogs * Number(config.inputTokensPerDog);
  const outputTokens = projectedDogs * Number(config.outputTokensPerDog);
  const estimatedCost = (inputTokens * Number(config.inputPricePerMillion) + outputTokens * Number(config.outputPricePerMillion)) / 1_000_000;
  const selectedForReport = selected.map((org) => ({
    ...org,
    city: org.organization_city || null,
    source_activation: "not_performed",
    dog_publication: "not_performed",
    source_reliability_status: org.source_reliability_status || "unverified_new_source",
  }));
  return {
    generated_at: new Date(config.now ?? Date.now()).toISOString(),
    mode: "MANUAL REVIEW ONLY — NO REGISTRATION, SOURCE ACTIVATION, ENRICHMENT, OR PUBLICATION",
    source_report_generated_at: discovery.generated_at,
    coverage_report_generated_at: new Date(reportTimestamp(coverage)).toISOString(),
    target_state_policy: { zero_inventory_states: zeroStates, thin_inventory_states: thinStates, thin_state_threshold: thinThreshold, preferred_states: preferredStates },
    limits: { max_organizations: maxOrganizations, max_candidate_dogs: maxCandidateDogs },
    selected_organization_count: selected.length,
    estimated_candidate_dogs: projectedDogs,
    qualification_status: selected.length ? "qualified_for_manual_review" : "no_candidates_qualified",
    coverage_verification: {
      status: "verified",
      evidence: coverage?.verification?.status === "verified" ? "weekly_nationwide_report" : "complete_legacy_state_totals",
    },
    states: [...new Set(selected.map((org) => org.state))],
    expected_qualified_dogs: projectedDogs,
    source_reliability: "unverified until a separately authorized, fresh complete-roster synchronization succeeds",
    location_provenance: "organization directory geography is used only to prioritize a state; animal location fields remain unverified until RescueGroups field semantics establish actual placement",
    enrichment_estimate: {
      model: config.model || "gpt-4o-mini",
      daily_cap: dailyCap,
      processing_days_at_existing_cap: Math.ceil(projectedDogs / dailyCap),
      input_tokens_estimate: inputTokens,
      output_tokens_estimate: outputTokens,
      estimated_cost_usd: Math.round(estimatedCost * 1_000_000) / 1_000_000,
      note: "Estimate only; this selection does not enqueue enrichment.",
    },
    selected: selectedForReport,
    cohorts: selectedForReport.length ? [{ name: "A", organization_count: selectedForReport.length, expected_qualified_dogs: projectedDogs, organizations: selectedForReport }] : [],
    rejected,
  };
}

function parseCliArgs(argv) {
  const result = { discovery: DEFAULT_DISCOVERY_INPUT, output: DEFAULT_OUTPUT };
  for (const arg of argv) {
    if (arg.startsWith("--discovery=")) result.discovery = path.resolve(arg.slice("--discovery=".length));
    else if (arg.startsWith("--coverage=")) result.coverage = path.resolve(arg.slice("--coverage=".length));
    else if (arg.startsWith("--output=")) result.output = path.resolve(arg.slice("--output=".length));
    else if (arg.startsWith("--max-sources=")) result.maxOrganizations = arg.slice("--max-sources=".length);
    else if (arg.startsWith("--max-dogs=")) result.maxCandidateDogs = arg.slice("--max-dogs=".length);
    else if (arg.startsWith("--thin-threshold=")) result.thinStateThreshold = arg.slice("--thin-threshold=".length);
    else if (arg.startsWith("--preferred-states=")) result.preferredStates = arg.slice("--preferred-states=".length).split(",").filter(Boolean);
  }
  return result;
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.coverage) throw new Error("Pass --coverage=<fresh nationwide coverage report>; state quotas are never assumed.");
  const discovery = JSON.parse(fs.readFileSync(args.discovery, "utf8"));
  const coverage = JSON.parse(fs.readFileSync(args.coverage, "utf8"));
  const report = selectOrganizations(discovery, coverage, args);
  const output = assertPrivateOutput(args.output);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(output, 0o600);
  console.log(JSON.stringify({ target_state_policy: report.target_state_policy, limits: report.limits, selected_organization_count: report.selected_organization_count, estimated_candidate_dogs: report.estimated_candidate_dogs, enrichment_estimate: report.enrichment_estimate, effects: "no_source_activation_no_publication" }, null, 2));
}

if (require.main === module) {
  try { main(); } catch (error) {
    console.error(JSON.stringify({ selection: "unverified", error: String(error?.message || "selection_failed").slice(0, 180) }));
    process.exitCode = 1;
  }
}

module.exports = { DEFAULTS, US_STATES, assertFreshReports, assertPrivateOutput, candidateIdentityIssues, selectOrganizations, stateCountsFromCoverage };

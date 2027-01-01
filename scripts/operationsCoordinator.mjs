import { founderPulse } from "./incidentTimeline.mjs";
import { isValidAggregateCoverageReport } from "./nationwideCoverageReport.mjs";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const MAX_OPERATIONS_INPUT_BYTES = 5 * 1024 * 1024;
export const MAX_ACTIVE_OPERATION_ISSUES = 100;
const PRIORITY = Object.freeze({ critical: 0, high: 1, routine: 2, growth: 3 });
const SOURCE_STATUSES = new Set(["success", "failed", "partial", "unverified", "disabled"]);
const ISSUE_PRIORITIES = new Set(Object.keys(PRIORITY));
const SAFE_SOURCE_ERROR_CATEGORY = /^[a-z0-9_]{1,64}$/;
const MONITOR_STATUSES = new Set(["pass", "fail", "partial", "unverified"]);
const LOGO_COUNT_FIELDS = ["considered", "discovered", "no_candidate", "fetch_failed", "broken", "rejected", "failed"];

const slug = (value) => String(value || "unknown").toLowerCase().normalize("NFKD")
  .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "unknown";
const parsedTime = (value) => {
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? parsed : null;
};
const hoursOld = (value, now) => {
  const timestamp = parsedTime(value);
  return timestamp === null ? null : Math.max(0, (now - timestamp) / HOUR_MS);
};

function inputState(payload, { now, maxAgeHours, timestampPath = "generated_at", validate = () => true } = {}) {
  if (!payload) return { status: "unavailable", detail: "No artifact was supplied." };
  if (payload.__artifact_error) return { status: "unverified", detail: "Artifact could not be read or did not pass provenance validation." };
  if (!validate(payload)) return { status: "unverified", detail: "Artifact schema or required fields are invalid." };
  const timestamp = timestampPath.split(".").reduce((value, key) => value?.[key], payload);
  const age = hoursOld(timestamp, now);
  if (age === null) return { status: "unverified", detail: "Artifact timestamp is missing or invalid." };
  if (age > maxAgeHours) return { status: "stale", age_hours: Number(age.toFixed(1)), detail: `Artifact is ${age.toFixed(1)} hours old.` };
  return { status: "current", age_hours: Number(age.toFixed(1)), detail: "Current artifact." };
}

function addIssue(issues, issue) {
  issues.set(issue.id, issue);
}

export function sourceIssueId(source) {
  return `inventory-source:${slug(source.source)}`;
}

function buildIssue({ id, system, category, priority = "routine", title, detail, existingJob, action, approvalRequired = false, escalationRequired = false }) {
  return {
    id: String(id).slice(0, 240), system: String(system).slice(0, 48), category: String(category).slice(0, 80), priority,
    title: String(title).replace(/[\r\n\u0000-\u001f]+/g, " ").slice(0, 240),
    detail: String(detail).replace(/[\r\n\u0000-\u001f]+/g, " ").slice(0, 600),
    existing_job: String(existingJob).slice(0, 120),
    recommended_action: String(action).replace(/[\r\n\u0000-\u001f]+/g, " ").slice(0, 400),
    approval_required: approvalRequired, escalation_required: escalationRequired,
  };
}

function checkName(check) {
  return String(check?.name || "Operational check").slice(0, 120);
}

function safeCoverageState(report) {
  return isValidAggregateCoverageReport(report);
}

function validCount(value) {
  return value === undefined || value === null || Number.isFinite(Number(value)) && Number(value) >= 0;
}

function validNonnegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validSyncArtifact(value) {
  return value.schema_version === 1 && Array.isArray(value.sources) && value.sources.every((source) =>
    source && typeof source === "object" && !Array.isArray(source) &&
    typeof source.source === "string" && source.source.length > 0 && source.source.length <= 240 &&
    typeof source.enabled === "boolean" && SOURCE_STATUSES.has(source.status) &&
    (source.error_category === undefined || source.error_category === null || typeof source.error_category === "string" && SAFE_SOURCE_ERROR_CATEGORY.test(source.error_category)) &&
    (source.last_successful_sync_at === undefined || source.last_successful_sync_at === null || parsedTime(source.last_successful_sync_at) !== null) &&
    [source.inserted_count, source.updated_count, source.failed_count].every(validCount));
}

function validEnrichmentArtifact(value) {
  return value.schema_version === 1 && ["success", "partial", "failed"].includes(value.status) &&
    [value.attempted, value.updated, value.failed].every(validNonnegativeInteger) &&
    (value.backlog_remaining === null || validNonnegativeInteger(value.backlog_remaining)) &&
    (value.estimated_run_cost_usd === null || Number.isFinite(value.estimated_run_cost_usd) && value.estimated_run_cost_usd >= 0);
}

function validLogoArtifact(value) {
  return value.schema_version === 1 && ["success", "partial"].includes(value.status) && value.counts && typeof value.counts === "object" &&
    LOGO_COUNT_FIELDS.every((field) => validNonnegativeInteger(value.counts[field]));
}

function validMonitorArtifact(value) {
  return Array.isArray(value.checks) && value.checks.every((check) => check && typeof check === "object" && !Array.isArray(check) &&
    typeof check.name === "string" && check.name.length > 0 && check.name.length <= 240 && MONITOR_STATUSES.has(check.status) &&
    (check.blocksAdoption === undefined || typeof check.blocksAdoption === "boolean"));
}

function validIssue(issue) {
  return issue && typeof issue === "object" && !Array.isArray(issue) &&
    typeof issue.id === "string" && issue.id.length > 0 && issue.id.length <= 240 &&
    typeof issue.title === "string" && issue.title.length <= 240 &&
    ISSUE_PRIORITIES.has(issue.priority) && typeof issue.category === "string" && issue.category.length <= 80;
}

function validActiveIssue(issue) {
  return validIssue(issue) && typeof issue.detail === "string" && issue.detail.length <= 600 &&
    typeof issue.recommended_action === "string" && issue.recommended_action.length <= 400 &&
    typeof issue.existing_job === "string" && issue.existing_job.length <= 120 &&
    typeof issue.approval_required === "boolean" && typeof issue.escalation_required === "boolean";
}

function validResolvedIssue(issue) {
  return issue && typeof issue.id === "string" && issue.id.length > 0 && issue.id.length <= 240 &&
    typeof issue.title === "string" && issue.title.length <= 240 && parsedTime(issue.resolved_at) !== null &&
    typeof issue.resolved_by_run === "string";
}

function validCoordinatorState(value) {
  return value.schema_version === 1 && Array.isArray(value.active_issues) && value.active_issues.length <= MAX_ACTIVE_OPERATION_ISSUES && value.active_issues.every(validActiveIssue) &&
    (value.resolved_issues === undefined || Array.isArray(value.resolved_issues) && value.resolved_issues.length <= MAX_ACTIVE_OPERATION_ISSUES && value.resolved_issues.every(validResolvedIssue));
}

function validDailyOperationsReport(value) {
  const systems = value.systems;
  return value.schema_version === 1 && typeof value.run_id === "string" &&
    systems && typeof systems === "object" && ["inventory", "enrichment", "logos", "monitoring", "matching_coverage", "coordinator_state"].every((key) => systems[key] && typeof systems[key].status === "string") &&
    value.work_completed && typeof value.work_completed === "object" &&
    Array.isArray(value.active_issues) && value.active_issues.length <= MAX_ACTIVE_OPERATION_ISSUES && value.active_issues.every(validActiveIssue) &&
    Array.isArray(value.resolved_issues) && value.resolved_issues.length <= MAX_ACTIVE_OPERATION_ISSUES && value.resolved_issues.every(validResolvedIssue);
}

export function buildOperationsReport({
  now = new Date(), runId = "local", mode = "daily", sync = null, enrichment = null,
  logos = null, monitoring = null, coverage = null, previousState = null,
} = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(nowMs)) throw new TypeError("A valid report timestamp is required.");
  if (!["daily", "weekly"].includes(mode)) throw new TypeError("mode must be daily or weekly.");
  const issues = new Map();
  const systems = {};
  const syncState = inputState(sync, { now: nowMs, maxAgeHours: 72, validate: validSyncArtifact });
  const enrichmentState = inputState(enrichment, { now: nowMs, maxAgeHours: 72, validate: validEnrichmentArtifact });
  const logoState = inputState(logos, { now: nowMs, maxAgeHours: 72, validate: validLogoArtifact });
  const monitorState = inputState(monitoring, { now: nowMs, maxAgeHours: 30, timestampPath: "checkedAt", validate: validMonitorArtifact });
  const coverageState = inputState(coverage, { now: nowMs, maxAgeHours: 8 * 24, timestampPath: "verification.reference_timestamp", validate: (x) => Boolean(x.verification?.status) });
  const coordinatorState = inputState(previousState, { now: nowMs, maxAgeHours: 90 * 24, validate: validCoordinatorState });

  systems.inventory = { ...syncState, run_outcome: "unavailable", enabled_sources: null, successful_sources: null, failed_sources: null, disabled_sources: null, dogs_inserted: null, dogs_updated: null, failed_upserts: null };
  systems.enrichment = { ...enrichmentState };
  systems.logos = { ...logoState };
  systems.monitoring = { ...monitorState, journey_status: "unavailable", failed_checks: 0 };
  systems.matching_coverage = { ...coverageState, verification: coverage?.verification?.status || "unavailable" };
  systems.coordinator_state = { ...coordinatorState, tracked_issues: coordinatorState.status === "current" ? previousState.active_issues.length : null };

  const enabledSources = syncState.status === "current" ? sync.sources.filter((source) => source.enabled === true) : [];
  if (syncState.status === "current") {
    Object.assign(systems.inventory, {
      enabled_sources: enabledSources.length,
      successful_sources: enabledSources.filter((source) => source.status === "success").length,
      failed_sources: enabledSources.filter((source) => ["failed", "partial", "unverified"].includes(source.status)).length,
      disabled_sources: sync.sources.filter((source) => source.enabled === false).length,
      dogs_inserted: enabledSources.reduce((sum, source) => sum + (Number(source.inserted_count) || 0), 0),
      dogs_updated: enabledSources.reduce((sum, source) => sum + (Number(source.updated_count) || 0), 0),
      failed_upserts: enabledSources.reduce((sum, source) => sum + (Number(source.failed_count) || 0), 0),
    });
  }

  if (syncState.status !== "current") {
    addIssue(issues, buildIssue({ id: "inventory:sync-evidence-unavailable", system: "inventory", category: "data_unverified", priority: "high", title: "Inventory sync evidence is unavailable", detail: syncState.detail, existingJob: "Sync RescueGroups Dogs", action: "Inspect the latest sanitized source-health artifact before changing any listing or source." }));
  } else {
    for (const source of enabledSources) {
      const age = hoursOld(source.last_successful_sync_at, nowMs);
      const failed = ["failed", "partial", "unverified"].includes(source.status);
      const stale = age === null || age > 72;
      if (!failed && !stale) continue;
      const id = sourceIssueId(source);
      const critical = stale;
      addIssue(issues, buildIssue({
        id, system: "inventory", category: failed ? "source_refresh_failure" : "source_stale",
        priority: critical ? "critical" : "high",
        title: `${source.source}: ${stale ? "source freshness exceeds 72 hours" : "sync did not complete"}`,
        detail: `${source.error_category || source.status || "unknown source status"}; last successful sync ${source.last_successful_sync_at || "unknown"}. The 72-hour publication safeguard remains in force.`,
        existingJob: "Sync RescueGroups Dogs",
        action: source.error_category === "incomplete_upstream_response"
          ? "Allow the existing bounded retry schedule to recover; inspect the provider response and preserve complete-roster validation. Do not treat this as an empty roster."
          : "Review this source’s sanitized run outcome and complete-roster evidence before any retry or source-state change.",
      }));
    }
  }

  if (enrichmentState.status !== "current") {
    systems.enrichment.status = enrichmentState.status;
  } else {
    systems.enrichment = { ...enrichmentState, attempted: Number(enrichment.attempted) || 0, updated: Number(enrichment.updated) || 0, failed: Number(enrichment.failed) || 0, backlog_remaining: Number.isInteger(enrichment.backlog_remaining) ? enrichment.backlog_remaining : null, estimated_run_cost_usd: Number.isFinite(enrichment.estimated_run_cost_usd) ? enrichment.estimated_run_cost_usd : null };
    if (enrichment.failed > 0 || enrichment.status === "failed" || enrichment.status === "partial") {
      addIssue(issues, buildIssue({ id: "enrichment:run-failure", system: "enrichment", category: "routine_maintenance", priority: "routine", title: "AI enrichment run needs review", detail: `${enrichment.failed || 0} failed attempt(s); backlog ${Number.isInteger(enrichment.backlog_remaining) ? enrichment.backlog_remaining : "unavailable"}.`, existingJob: "Enrich Dog Profiles with AI", action: "Review token and failure summaries before authorizing any larger batch or model spend." }));
    }
    if (Number(enrichment.backlog_remaining) > 0 && (enrichment.backlog_persistent || enrichment.backlog_growing)) {
      addIssue(issues, buildIssue({ id: "enrichment:backlog-persistent", system: "enrichment", category: "backlog", priority: "high", title: "AI enrichment backlog is persisting or growing", detail: `${enrichment.backlog_remaining} eligible dogs remain; no new batch is started by the coordinator.`, existingJob: "Enrich Dog Profiles with AI", action: "Review the existing bounded queue and its cost estimate before changing caps." }));
    }
  }

  if (logoState.status === "current") {
    systems.logos = { ...logoState, counts: logos.counts };
    const broken = Number(logos.counts.broken) || 0;
    const fetchFailed = Number(logos.counts.fetch_failed) || 0;
    const noCandidate = Number(logos.counts.no_candidate) || 0;
    const rejected = Number(logos.counts.rejected) || 0;
    if (broken + fetchFailed + noCandidate + rejected > 0 || Number(logos.counts.failed) > 0) {
      addIssue(issues, buildIssue({ id: "logos:discovery-gaps", system: "logos", category: "routine_maintenance", priority: "routine", title: "Shelter logo discovery left unresolved gaps", detail: `${broken} broken, ${fetchFailed} fetch failures, ${noCandidate} with no candidate, ${rejected} rejected; counts cover only this bounded run.`, existingJob: "Discover Shelter Logos", action: "Keep the branded fallback. Review official-site evidence for high-visibility organizations; do not accept unverified imagery." }));
    }
  } else {
    addIssue(issues, buildIssue({ id: "logos:coverage-unavailable", system: "logos", category: "data_unverified", priority: "routine", title: "Shelter logo outcomes are unavailable or stale", detail: logoState.detail, existingJob: "Discover Shelter Logos", action: "Read the sanitized logo summary; no logo coverage rate is inferred." }));
  }

  const journeyChecks = monitorState.status === "current" ? monitoring.checks : [];
  const syncWorkflowCheck = journeyChecks.find((check) => checkName(check) === "RescueGroups sync workflow");
  if (syncState.status === "current") {
    if (systems.inventory.enabled_sources === 0) systems.inventory.run_outcome = "unverified";
    else if (systems.inventory.failed_sources >= systems.inventory.enabled_sources) systems.inventory.run_outcome = "systemic_failure";
    else if (systems.inventory.failed_sources > 0) systems.inventory.run_outcome = "partial_source_failure";
    else if (["fail", "partial"].includes(syncWorkflowCheck?.status)) systems.inventory.run_outcome = "systemic_failure";
    else if (syncWorkflowCheck?.status === "pass") systems.inventory.run_outcome = "complete";
    else systems.inventory.run_outcome = "unverified";
  }
  const journeyNames = ["Production homepage", "Essential quiz", "Quiz-to-results journey", "Matched dog profile", "Official adoption destination", "Critical JavaScript exceptions"];
  const journeyResults = journeyChecks.filter((check) => journeyNames.includes(check.name));
  systems.monitoring.journey_status = !journeyResults.length ? "unavailable" : journeyResults.some((check) => check.status === "fail") ? "failed" : journeyResults.some((check) => check.status === "unverified") ? "unverified" : "passed";
  systems.monitoring.failed_checks = monitorState.status === "current" ? monitoring.checks.filter((check) => ["fail", "partial"].includes(check.status)).length : null;
  if (monitorState.status !== "current") {
    addIssue(issues, buildIssue({ id: "monitoring:report-unavailable", system: "monitoring", category: "data_unverified", priority: "high", title: "Production monitoring evidence is unavailable or stale", detail: monitorState.detail, existingJob: "Production Monitoring", action: "Inspect the latest monitoring report; do not infer the adoption journey is healthy." }));
  } else {
    const syncSourceSignals = new Set([...issues.keys()].filter((id) => id.startsWith("inventory-source:")));
    for (const check of monitoring.checks) {
      if (!["fail", "partial"].includes(check.status)) continue;
      const name = checkName(check);
      const sourcePrefix = "RescueGroups source: ";
      if (name.startsWith(sourcePrefix)) {
        const sourceId = `inventory-source:${slug(name.slice(sourcePrefix.length))}`;
        if (!issues.has(sourceId)) addIssue(issues, buildIssue({ id: sourceId, system: "inventory", category: "source_freshness", priority: "critical", title: `${name.slice(sourcePrefix.length)}: monitored source freshness failed`, detail: check.detail || "Source freshness failed.", existingJob: "Sync RescueGroups Dogs", action: "Inspect source-level sync status; keep stale listings hidden." }));
        continue;
      }
      if (name === "RescueGroups sync workflow" && syncSourceSignals.size) continue;
      const adoptionBlocker = check.blocksAdoption === true;
      const id = `monitoring:${slug(name)}`;
      const systemicSyncFailure = name === "RescueGroups sync workflow";
      addIssue(issues, buildIssue({ id, system: systemicSyncFailure ? "inventory" : "monitoring", category: adoptionBlocker ? "adoption_journey_blocker" : systemicSyncFailure ? "systemic_failure" : "data_freshness", priority: adoptionBlocker ? "critical" : "high", title: `${name} needs attention`, detail: check.detail || `Monitor status: ${check.status}.`, existingJob: systemicSyncFailure ? "Sync RescueGroups Dogs" : "Production Monitoring", action: "Review the workflow-level diagnostics; source listings retain the complete-roster and 72-hour safeguards." }));
    }
  }

  if (coverageState.status !== "current" || !safeCoverageState(coverage)) {
    systems.matching_coverage.status = coverageState.status === "current" ? "unverified" : coverageState.status;
    systems.matching_coverage.detail = coverage?.verification?.reason || coverageState.detail;
    addIssue(issues, buildIssue({ id: "coverage:inventory-unverified", system: "coverage", category: "data_unverified", priority: "high", title: "Matching coverage is unverified", detail: systems.matching_coverage.detail || "Coverage values are unavailable and must not be interpreted as zero.", existingJob: "Nationwide Matching Coverage Audit", action: "Review the public read-only query and exact-count pagination diagnostics; keep coverage values unavailable until verification passes." }));
  } else {
    const underserved = coverage.realistic_matching?.underserved_adopter_scenarios || [];
    const zeroStates = coverage.nationwide_coverage.zero_inventory_states || [];
    systems.matching_coverage = { ...coverageState, status: "verified", public_dogs: coverage.nationwide_coverage.public_dogs, states_with_inventory: coverage.nationwide_coverage.states_with_public_inventory, zero_inventory_states: zeroStates, underserved_scenarios: underserved.slice(0, 5).map((row) => row.adopter_scenario) };
    if (zeroStates.length || underserved.length) {
      addIssue(issues, buildIssue({ id: "coverage:underserved-scenarios", system: "coverage", category: "growth_opportunity", priority: "growth", title: "Verified inventory gaps are available for review", detail: `${zeroStates.length} zero-inventory state(s); ${underserved.length} underserved lifestyle scenario(s).`, existingJob: "Nationwide Matching Coverage Audit", action: "Use the report to prioritize permissioned source research and manual qualification; do not auto-activate organizations.", approvalRequired: true }));
    }
  }

  const previous = coordinatorState.status === "current" ? previousState : null;
  const previousById = new Map((previous?.active_issues || []).map((issue) => [issue.id, issue]));
  const sameRun = previous?.last_run_id === String(runId);
  const activeIssues = [...issues.values()].map((issue) => {
    const prior = previousById.get(issue.id);
    const consecutive = prior ? Number(prior.consecutive_runs || 1) + (sameRun ? 0 : 1) : 1;
    return { ...issue, first_seen_at: prior?.first_seen_at || new Date(nowMs).toISOString(), last_seen_at: new Date(nowMs).toISOString(), occurrences: Number(prior?.occurrences || 0) + (sameRun ? 0 : 1), consecutive_runs: consecutive, escalation_required: issue.escalation_required || consecutive >= 3 && issue.category === "source_refresh_failure" };
  }).sort((a, b) => PRIORITY[a.priority] - PRIORITY[b.priority] || a.title.localeCompare(b.title)).slice(0, MAX_ACTIVE_OPERATION_ISSUES);

  const verifiedFamilies = new Set();
  if (syncState.status === "current") verifiedFamilies.add("inventory");
  if (enrichmentState.status === "current") verifiedFamilies.add("enrichment");
  if (logoState.status === "current") verifiedFamilies.add("logos");
  if (monitorState.status === "current") verifiedFamilies.add("monitoring");
  if (coverageState.status === "current" && safeCoverageState(coverage)) verifiedFamilies.add("coverage");
  const activeIds = new Set(activeIssues.map((issue) => issue.id));
  const resolved = [...(previous?.resolved_issues || [])];
  for (const prior of previous?.active_issues || []) {
    const family = prior.id.startsWith("inventory-source:") ? "inventory" : prior.id.split(":", 1)[0];
    if (!activeIds.has(prior.id) && verifiedFamilies.has(family)) resolved.push({ id: prior.id, title: prior.title, resolved_at: new Date(nowMs).toISOString(), resolved_by_run: String(runId) });
    else if (!activeIds.has(prior.id)) activeIssues.push({ ...prior, status: "awaiting_verification" });
  }
  activeIssues.sort((a, b) => PRIORITY[a.priority] - PRIORITY[b.priority] || a.title.localeCompare(b.title));
  activeIssues.splice(MAX_ACTIVE_OPERATION_ISSUES);

  const report = {
    schema_version: 1, generated_at: new Date(nowMs).toISOString(), run_id: String(runId), mode,
    inputs: { inventory: systems.inventory.status, enrichment: systems.enrichment.status, logos: systems.logos.status, monitoring: systems.monitoring.status, matching_coverage: systems.matching_coverage.status, coordinator_state: systems.coordinator_state.status },
    systems,
    work_completed: {
      inventory_sources_succeeded: syncState.status === "current" ? systems.inventory.successful_sources : null,
      inventory_sources_failed: syncState.status === "current" ? systems.inventory.failed_sources : null,
      inventory_sources_disabled: syncState.status === "current" ? systems.inventory.disabled_sources : null,
      dogs_inserted: syncState.status === "current" ? systems.inventory.dogs_inserted : null,
      dogs_updated: syncState.status === "current" ? systems.inventory.dogs_updated : null,
      enrichment_attempted: systems.enrichment.attempted ?? null, enrichment_updated: systems.enrichment.updated ?? null,
      logos_discovered: systems.logos.counts?.discovered ?? null,
      monitoring_journey: systems.monitoring.journey_status,
      matching_coverage: systems.matching_coverage.status,
    },
    active_issues: activeIssues,
    resolved_issues: resolved.slice(-100),
    state: { schema_version: 1, last_run_id: String(runId), generated_at: new Date(nowMs).toISOString(), active_issues: activeIssues, resolved_issues: resolved.slice(-100) },
  };
  return report;
}

export function buildWeeklyFounderBriefing({ dailyReport, coverage, now = new Date(), runId = "weekly-local" } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(nowMs)) throw new TypeError("A valid report timestamp is required.");
  if (!dailyReport || !validDailyOperationsReport(dailyReport)) {
    const fallback = buildOperationsReport({ now: nowMs, runId, mode: "weekly", coverage });
    fallback.active_issues.unshift(buildIssue({ id: "operations:daily-input-unavailable", system: "operations", category: "data_unverified", priority: "high", title: "Latest daily operations report is unavailable", detail: "Weekly briefing cannot verify daily inventory, enrichment, logo, or monitoring outcomes.", existingJob: "Production Monitoring", action: "Review the latest daily coordinator artifact; unavailable inputs are not treated as healthy." }));
    fallback.state.active_issues = fallback.active_issues;
    return fallback;
  }
  const report = structuredClone(dailyReport);
  report.generated_at = new Date(nowMs).toISOString();
  report.run_id = String(runId);
  report.mode = "weekly";
  const dailyAge = hoursOld(dailyReport.generated_at, nowMs);
  report.daily_report_status = dailyAge === null ? "unverified" : dailyAge > 72 ? "stale" : "current";
  report.systems.matching_coverage = report.systems.matching_coverage || { status: "unavailable" };
  const coverageAge = hoursOld(coverage?.verification?.reference_timestamp, nowMs);
  const isVerified = safeCoverageState(coverage) && coverageAge !== null && coverageAge <= 8 * 24;
  report.active_issues = report.active_issues.filter((issue) => issue.id !== "coverage:inventory-unverified" && issue.id !== "coverage:underserved-scenarios");
  if (isVerified) {
    const zeroStates = coverage.nationwide_coverage.zero_inventory_states || [];
    const underserved = coverage.realistic_matching?.underserved_adopter_scenarios || [];
    report.systems.matching_coverage = { status: "verified", age_hours: Number(coverageAge.toFixed(1)), verification: "verified", public_dogs: coverage.nationwide_coverage.public_dogs, states_with_inventory: coverage.nationwide_coverage.states_with_public_inventory, zero_inventory_states: zeroStates, underserved_scenarios: underserved.slice(0, 5).map((row) => row.adopter_scenario) };
    report.inputs.matching_coverage = "verified";
    report.work_completed.matching_coverage = "verified";
    if (zeroStates.length || underserved.length) report.active_issues.push(buildIssue({ id: "coverage:underserved-scenarios", system: "coverage", category: "growth_opportunity", priority: "growth", title: "Verified inventory gaps are available for review", detail: `${zeroStates.length} zero-inventory state(s); ${underserved.length} underserved lifestyle scenario(s).`, existingJob: "Nationwide Matching Coverage Audit", action: "Use the report to prioritize permissioned source research and manual qualification; do not auto-activate organizations.", approvalRequired: true }));
  } else {
    const detail = coverage?.verification?.reason || (coverageAge !== null && coverageAge > 8 * 24 ? "Coverage report is older than eight days." : "A recent verified coverage report was not supplied.");
    report.systems.matching_coverage = { status: coverage?.verification?.status === "unverified" ? "unverified" : "stale", verification: coverage?.verification?.status || "unavailable", detail };
    report.inputs.matching_coverage = report.systems.matching_coverage.status;
    report.work_completed.matching_coverage = report.systems.matching_coverage.status;
    report.active_issues.push(buildIssue({ id: "coverage:inventory-unverified", system: "coverage", category: "data_unverified", priority: "high", title: "Matching coverage is unverified or stale", detail: `${detail} Coverage values are unavailable, not zero.`, existingJob: "Nationwide Matching Coverage Audit", action: "Review the public read-only query and exact-count pagination diagnostics before acting on geographic gaps." }));
  }
  if (report.daily_report_status !== "current") report.active_issues.push(buildIssue({ id: "operations:daily-report-stale", system: "operations", category: "data_unverified", priority: "high", title: "Daily operations evidence is stale or unverified", detail: `The daily report is ${report.daily_report_status}; its job outcomes may no longer be current.`, existingJob: "Production Monitoring", action: "Review the newest daily operations artifact before relying on this briefing." }));
  report.active_issues.sort((a, b) => PRIORITY[a.priority] - PRIORITY[b.priority] || a.title.localeCompare(b.title));
  report.active_issues = report.active_issues.slice(0, MAX_ACTIVE_OPERATION_ISSUES);
  return report;
}

function inputLabel(value) {
  return `${value.status}${value.age_hours === undefined ? "" : ` (${value.age_hours}h old)`}`;
}

function markdownText(value) {
  return String(value ?? "unavailable")
    .replace(/[\r\n\u0000-\u001f]+/g, " ")
    .slice(0, 600)
    .replace(/[\\`*_{}\[\]()<>#+.!|~-]/g, "\\$&");
}

function incidentSummary(report) {
  if (!report.incidents) return [];
  const { classification, reasons, recoveries, public_check: proof } = report.incidents;
  if (report.mode === "weekly") {
    if (report.daily_report_status !== "current") return ["Source digest unavailable. Daily evidence expired.", ""];
    const events = report.state.notification_history.weekly.filter(x =>
      Date.parse(report.generated_at) - Date.parse(x.at) <= 7 * DAY_MS);
    return ["## Source digest for the past seven days", "",
      ...new Set(events.map(x => "- " + markdownText(x.name) + " — " + markdownText(x.event))),
      ...(events.length ? [] : ["No verified repeats or recoveries recorded."]), ""];
  }
  return ["## Production status — " + markdownText(classification), "",
    "Immediate alert — " + (report.incidents.alert ? [...new Set(reasons)].map(markdownText).join(", ") : "none"),
    proof ? "Anonymous listings checked " + proof.rows + ", stale " + proof.stale +
      ", sitemap differences " + proof.sitemap.reduce((n,s) => n + s.extra + s.missing, 0) + "." : "Public containment unverified.",
    "Verified source recoveries: " + recoveries.length + ".",
    ...recoveries.map(name => "- Recovered — " + markdownText(name)),
    ...(classification === "contained" ? report.state.notification_history.open.map(x => {
      const exposed = proof?.affected_sources?.find(source => source.name === x.name)?.public_listings;
      return "- " + markdownText(x.name) + " — " + (exposed ?? "unknown") + " public listings" +
        (x.acknowledged ? " — acknowledged, weekly digest" : " — acknowledgement ID " + x.ack);
    }) : []), ""];
}

export function renderOperationsSummary(report) {
  const weekly = report.mode === "weekly";
  const lines = [
    weekly ? "# Weekly Hooman Finder operations briefing" : "# Daily Hooman Finder operations summary",
    "",
    `Generated ${report.generated_at}. This coordinator is deterministic and read-only; it does not retry providers, publish inventory, spend on AI, or change source states.`,
    "",
    ...founderPulse(report),
    ...incidentSummary(report),
    "## Input status",
    "",
    `- Inventory sync: ${markdownText(inputLabel(report.systems.inventory))} — outcome ${markdownText(report.systems.inventory.run_outcome)}; ${report.systems.inventory.enabled_sources === null && report.systems.inventory.status !== "current" ? "source counts unavailable" : `${report.systems.inventory.successful_sources}/${report.systems.inventory.enabled_sources} enabled sources succeeded; ${report.systems.inventory.failed_sources} need review; ${report.systems.inventory.disabled_sources} intentionally disabled`}.`,
    `- Enrichment: ${markdownText(inputLabel(report.systems.enrichment))} — attempted ${report.systems.enrichment.attempted ?? "unavailable"}, updated ${report.systems.enrichment.updated ?? "unavailable"}, remaining ${report.systems.enrichment.backlog_remaining ?? "unavailable"}, estimated run cost ${report.systems.enrichment.estimated_run_cost_usd === null || report.systems.enrichment.estimated_run_cost_usd === undefined ? "unavailable" : `$${report.systems.enrichment.estimated_run_cost_usd}`}.`,
    `- Logo discovery: ${markdownText(inputLabel(report.systems.logos))} — ${report.systems.logos.counts ? `${report.systems.logos.counts.discovered ?? 0} discovered in this bounded batch` : "outcomes unavailable"}.`,
    `- Production monitoring: ${markdownText(inputLabel(report.systems.monitoring))} — journey ${markdownText(report.systems.monitoring.journey_status)}; ${report.systems.monitoring.failed_checks ?? "failed-check count unavailable"} failed or partial checks.`,
    `- Matching coverage: ${markdownText(inputLabel(report.systems.matching_coverage))} — ${report.systems.matching_coverage.status === "verified" ? `${report.systems.matching_coverage.public_dogs} public dogs across ${report.systems.matching_coverage.states_with_inventory} states` : "unverified; values are unavailable, not zero"}.`,
    `- Issue history: ${markdownText(inputLabel(report.systems.coordinator_state))} — ${report.systems.coordinator_state.tracked_issues ?? "prior queue unavailable"} previously active issue(s).`,
    ...(report.systems.matching_coverage.status === "verified" ? [
      `- Zero-inventory states: ${(report.systems.matching_coverage.zero_inventory_states || []).map(markdownText).join(", ") || "none reported"}.`,
      `- Underserved lifestyle scenarios: ${(report.systems.matching_coverage.underserved_scenarios || []).map(markdownText).join("; ") || "none reported"}.`,
    ] : []),
    "",
    ...(weekly && report.inventory_briefing ? ["## Inventory rehearsal", "", ...report.inventory_briefing.map(line => "- " + markdownText(line)), ""] : []),
    "## Work completed",
    "",
    `- Inventory: ${report.work_completed.dogs_inserted ?? "unavailable"} inserted and ${report.work_completed.dogs_updated ?? "unavailable"} updated in the recorded source runs.`,
    `- Enrichment: ${report.work_completed.enrichment_attempted ?? "unavailable"} attempted; ${report.work_completed.enrichment_updated ?? "unavailable"} updated.`,
    `- Monitor journey: ${report.work_completed.monitoring_journey}. Coverage: ${report.work_completed.matching_coverage}.`,
    "",
    `## Prioritized queue (${report.active_issues.length} active)`,
    "",
    ...(report.active_issues.length ? report.active_issues.map((issue) => `- **${markdownText(issue.priority.toUpperCase())} · ${markdownText(issue.category)} · ${markdownText(issue.title)}** — ${markdownText(issue.detail)} Next: ${markdownText(issue.recommended_action)} Existing job: ${markdownText(issue.existing_job)}.${issue.approval_required ? " Founder approval required." : ""}${issue.escalation_required ? " Repeated across 3+ runs; escalate." : ""}`) : ["- No current actionable issues were identified from the available verified inputs."]),
    "",
    `Resolved this run: ${report.resolved_issues.filter(issue => issue.resolved_by_run === report.run_id).length}.`,
    "",
    weekly ? "## Founder decisions" : "## Decisions requiring approval",
    "",
    ...(report.active_issues.some((issue) => issue.approval_required) ? report.active_issues.filter((issue) => issue.approval_required).map((issue) => `- ${issue.title}: ${issue.recommended_action}`) : ["- None identified from current verified inputs." ]),
    "",
    "Source evidence is not a substitute for provider confirmation. Incomplete or unverified inventory is never interpreted as zero, and no euthanasia deadline is inferred.",
  ];
  return lines.join("\n");
}

// Same-run input only. Never copy free text, URLs or private policy objects.
export function inventoryBriefing(input, run, attempt) {
  const number = n => Number.isSafeInteger(n) && n >= 0 && n <= 1000000 ? n : null;
  const rg = input?.rescuegroups;
  const sources = input?.independent;
  if (!rg || !sources || input.run !== String(run) || input.attempt !== String(attempt)) return ["Inventory rehearsal unavailable."];
  const status = ["permission_required","coverage","identity_snapshot","snapshot_changed","request_scope","request_limit",
    "runtime_limit","incomplete_snapshot","http_failure","retry_after_exceeds_wait_limit","no_selection","identity_conflict",
    "unverified_roster","rehearsed","rescuegroups_authorization_missing_expired_or_unverified","rescuegroups_authorization_scope_mismatch"]
    .includes(rg.status) ? rg.status : "unverified";
  const count = n => number(n) ?? "unknown";
  const feed = name => sources.feeds?.[name]?.status === "accessible" ? count(sources.feeds[name].dogs) : "unverified";
  const lines = [
    "Independent research found " + feed("king") + " King County and " + feed("montgomery") + " Montgomery County dog records. Neither feed is cleared for publication.",
    "data provided by permission of King County",
    "Government catalog " + (sources.catalog_status === "searched" ? "searched" : "unverified") +
      ". Integration documentation changes flagged for review " + count(sources.changed) + ".",
    "RescueGroups rehearsal " + status.replaceAll("_"," ") + ". No activation or writes.",
  ];
  if (Array.isArray(sources.catalog)) {
    for (const lead of sources.catalog.slice(0,5)) {
      if (typeof lead === "string" && /^[a-z0-9.-]{1,80}\.gov\/[a-z0-9]{4}-[a-z0-9]{4}$/.test(lead)) lines.push("Dataset lead " + lead);
    }
  }
  for (const name of ["asm","shelterluv","nokill","adoptapet"]) {
    const value = sources.integrations?.[name];
    const sample = sources.samples?.[name];
    if (sample?.status === "authorized_sample") lines.push(name + " — authorized sample of " + count(sample.dogs) + " dogs, publication withheld.");
    else if (["unverified","deferred"].includes(sample?.status)) lines.push(name + " — sample " + sample.status + ".");
    else if (["documentation","unverified","deferred","discoverable"].includes(value)) lines.push(name + " — " + value + " only");
  }
  if (number(rg.discovered) !== null) lines.push(count(rg.discovered) + " organizations, " + count(rg.rejected) +
    " excluded, " + count(rg.scope) + " outside approved scope, " + count(rg.deferred) + " deferred, " + count(rg.selected) + " selected.");
  if (status === "rehearsed") {
    lines.push("Estimated unique additions " + count(rg.net_new) + " from " + count(rg.fetched) +
      " roster entries. Newly covered scenarios — suitable " + count(rg.gains?.suitable) +
      " (underserved " + count(rg.gains?.underserved) + "), strong " + count(rg.gains?.strong) + ".");
    for (const key of ["duplicate","publication","rights","destination","image","unverified","deferred"]) {
      if (number(rg.withheld?.[key])) lines.push("Withheld for " + key + " — " + rg.withheld[key]);
    }
    if (Array.isArray(rg.cohorts)) for (const org of rg.cohorts.slice(0,2)) {
      if (/^[a-f0-9]{12}$/.test(org?.reference) && /^[A-Z]{2}$/.test(org.state)) {
        lines.push("Review reference " + org.reference + " (" + org.state + "), " + count(org.eligible) + " eligible.");
      }
    }
  }
  if (input.prior === "unverified") lines.push("Candidate history unavailable. Rehearsal withheld.");
  lines.push("Web probes " + count(input.probes) + ". Discovery model spend $0. Worker elapsed " +
    (number(input.elapsed_ms) === null ? "unknown" : Math.ceil(input.elapsed_ms / 1000) + "s") + ".");
  return lines;
}

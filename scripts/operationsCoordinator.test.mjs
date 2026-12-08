import test from "node:test";
import assert from "node:assert/strict";
import { buildOperationsReport, buildWeeklyFounderBriefing, MAX_ACTIVE_OPERATION_ISSUES, renderOperationsSummary } from "./operationsCoordinator.mjs";
import { US_STATE_CODES } from "./nationwideCoverageReport.mjs";

const now = new Date("2026-12-06T22:30:00.000Z");
const source = (name, status, lastSuccess, errorCategory = null) => ({
  source: name, enabled: true, status, last_successful_sync_at: lastSuccess,
  fetched_count: status === "success" ? 10 : 0, inserted_count: 0, updated_count: 0,
  failed_count: 0, error_category: errorCategory,
});
const sync = {
  schema_version: 1, generated_at: "2026-12-06T19:00:00.000Z", run_id: "sync-1",
  sources: [
    ...Array.from({ length: 46 }, (_, index) => source(`Healthy Rescue ${index + 1}`, "success", "2026-12-06T18:00:00.000Z")),
    source("Angels Among Us Pet Rescue", "failed", "2026-11-24T10:00:00.000Z", "incomplete_upstream_response"),
    source("Woofs and Wags Dog Rescue", "failed", "2026-11-25T10:00:00.000Z", "incomplete_upstream_response"),
    { source: "Disabled A", enabled: false, status: "disabled" },
    { source: "Disabled B", enabled: false, status: "disabled" },
    { source: "Disabled C", enabled: false, status: "disabled" },
  ],
};
const enrichment = { schema_version: 1, generated_at: "2026-12-06T20:58:00.000Z", status: "success", attempted: 25, updated: 21, failed: 0, backlog_remaining: 4, estimated_run_cost_usd: 0.013 };
const logos = { schema_version: 1, generated_at: "2026-12-06T19:32:00.000Z", counts: { considered: 20, discovered: 2, no_candidate: 7, fetch_failed: 1, broken: 1, rejected: 2, failed: 0 } };
const monitoring = {
  checkedAt: "2026-12-06T22:23:00.000Z",
  checks: [
    { name: "Production homepage", status: "pass", blocksAdoption: true },
    { name: "Essential quiz", status: "pass", blocksAdoption: true },
    { name: "Quiz-to-results journey", status: "pass", blocksAdoption: true },
    { name: "Matched dog profile", status: "pass", blocksAdoption: true },
    { name: "Official adoption destination", status: "pass", blocksAdoption: true },
    { name: "Critical JavaScript exceptions", status: "pass", blocksAdoption: true },
    { name: "RescueGroups sync workflow", status: "fail", blocksAdoption: false },
    { name: "RescueGroups source: Angels Among Us Pet Rescue", status: "fail", blocksAdoption: false, detail: "Last successful sync exceeds 36h." },
    { name: "RescueGroups source: Woofs and Wags Dog Rescue", status: "fail", blocksAdoption: false, detail: "Last successful sync exceeds 36h." },
  ],
};
const unverifiedCoverage = { verification: { status: "unverified", reference_timestamp: "2026-12-01T06:51:00.000Z", reason: "Public inventory access or validation failed." } };

test("reviewed Dec 6 operational evidence becomes two deduplicated stale-source issues", () => {
  const report = buildOperationsReport({ now, runId: "monitor-1", sync, enrichment, logos, monitoring, coverage: unverifiedCoverage });
  assert.equal(report.systems.inventory.enabled_sources, 48);
  assert.equal(report.systems.inventory.successful_sources, 46);
  assert.equal(report.systems.inventory.failed_sources, 2);
  assert.equal(report.systems.inventory.disabled_sources, 3);
  assert.equal(report.systems.inventory.run_outcome, "partial_source_failure");
  assert.equal(report.systems.monitoring.journey_status, "passed");
  assert.equal(report.systems.monitoring.failed_checks, 3);
  assert.equal(report.active_issues.filter((issue) => issue.system === "inventory").length, 2);
  assert.ok(report.active_issues.every((issue) => issue.priority === "critical" || issue.system !== "inventory"));
  assert.equal(report.systems.matching_coverage.status, "unverified");
  assert.equal(report.systems.matching_coverage.public_dogs, undefined);
  assert.match(renderOperationsSummary(report), /unverified; values are unavailable, not zero/);
  assert.match(renderOperationsSummary(report), /incomplete\\_upstream\\_response/);
});

test("sync result explicitly separates complete, all-source systemic, and workflow-level failures", () => {
  const completeSync = { ...sync, sources: sync.sources.map((row) => row.enabled ? { ...row, status: "success", last_successful_sync_at: "2026-12-06T22:00:00.000Z" } : row) };
  const passingMonitor = { ...monitoring, checks: monitoring.checks.map((check) => check.name.startsWith("RescueGroups") ? { ...check, status: "pass" } : check) };
  const complete = buildOperationsReport({ now, sync: completeSync, monitoring: passingMonitor });
  assert.equal(complete.systems.inventory.run_outcome, "complete");

  const everySourceFailed = { ...sync, sources: sync.sources.map((row) => row.enabled ? { ...row, status: "failed", last_successful_sync_at: "2026-12-06T21:00:00.000Z" } : row) };
  const systemic = buildOperationsReport({ now, sync: everySourceFailed, monitoring });
  assert.equal(systemic.systems.inventory.run_outcome, "systemic_failure");

  const failedWorkflowOnlyChecks = passingMonitor.checks.map((check) => check.name === "RescueGroups sync workflow" ? { ...check, status: "fail" } : check);
  const failedWorkflowOnly = buildOperationsReport({ now, sync: completeSync, monitoring: { ...passingMonitor, checks: failedWorkflowOnlyChecks } });
  assert.equal(failedWorkflowOnly.systems.inventory.run_outcome, "systemic_failure");
  assert.ok(failedWorkflowOnly.active_issues.some((issue) => issue.category === "systemic_failure"));
});

test("missing and stale reports are explicit and never converted to zeros", () => {
  const report = buildOperationsReport({ now, runId: "monitor-missing", sync: null, coverage: unverifiedCoverage });
  assert.equal(report.inputs.inventory, "unavailable");
  assert.equal(report.inputs.coordinator_state, "unavailable");
  assert.match(renderOperationsSummary(report), /Issue history: unavailable/);
  assert.equal(report.systems.inventory.enabled_sources, null);
  assert.equal(report.systems.inventory.failed_sources, null);
  assert.equal(report.active_issues.find((issue) => issue.id === "inventory:sync-evidence-unavailable")?.priority, "high");
  assert.equal(report.systems.matching_coverage.status, "unverified");
  assert.equal(report.systems.matching_coverage.public_dogs, undefined);
});

test("malformed source rows stay unverified and untrusted artifact text cannot inject summary markup", () => {
  const malformed = buildOperationsReport({ now, runId: "malformed", sync: { ...sync, sources: [null] } });
  assert.equal(malformed.systems.inventory.status, "unverified");
  assert.equal(malformed.systems.inventory.failed_sources, null);

  const hostileMonitor = { ...monitoring, checks: [{ name: "Production homepage", status: "fail", blocksAdoption: true, detail: "<img src=x onerror=alert(1)>\nspoofed" }] };
  const report = buildOperationsReport({ now, runId: "hostile-text", monitoring: hostileMonitor });
  const summary = renderOperationsSummary(report);
  assert.match(summary, /\\<img/);
  assert.equal(summary.includes("\nspoofed"), false);
});

test("expired coordinator state is marked stale instead of silently resetting issue history", () => {
  const staleState = { schema_version: 1, generated_at: "2026-08-01T00:00:00.000Z", active_issues: [{ id: "coverage:old", title: "Old issue", system: "coverage", priority: "growth", category: "growth_opportunity", detail: "old", recommended_action: "review", existing_job: "coverage", approval_required: false, escalation_required: false }] };
  const report = buildOperationsReport({ now, runId: "stale-state", previousState: staleState });
  assert.equal(report.inputs.coordinator_state, "stale");
  assert.match(renderOperationsSummary(report), /Issue history: stale/);
  assert.ok(!report.active_issues.some((issue) => issue.id === "coverage:old"));
});

test("queue state is idempotent for a repeated run and escalates persistent source failure", () => {
  const first = buildOperationsReport({ now, runId: "run-1", sync, enrichment, logos, monitoring, coverage: unverifiedCoverage });
  const repeated = buildOperationsReport({ now, runId: "run-1", sync, enrichment, logos, monitoring, coverage: unverifiedCoverage, previousState: first.state });
  const issueId = "inventory-source:angels-among-us-pet-rescue";
  assert.equal(repeated.active_issues.find((issue) => issue.id === issueId)?.occurrences, 1);
  assert.equal(repeated.active_issues.find((issue) => issue.id === issueId)?.consecutive_runs, 1);
  const second = buildOperationsReport({ now, runId: "run-2", sync, enrichment, logos, monitoring, coverage: unverifiedCoverage, previousState: repeated.state });
  const third = buildOperationsReport({ now, runId: "run-3", sync, enrichment, logos, monitoring, coverage: unverifiedCoverage, previousState: second.state });
  assert.equal(third.active_issues.find((issue) => issue.id === issueId)?.consecutive_runs, 3);
  assert.equal(third.active_issues.find((issue) => issue.id === issueId)?.escalation_required, true);
});

test("verified coverage reports produce scenario and state growth items only from supplied values", () => {
  const coverage = {
    report_version: 1, matcher_revision: "matcher", profile_set_version: "profiles", report_definition_revision: "definition",
    verification: { status: "verified", reference_timestamp: "2026-12-06T21:00:00.000Z" },
    nationwide_coverage: { public_dogs: 100, states_with_public_inventory: 40, zero_inventory_states: ["AK"], state_inventory: US_STATE_CODES.map((state) => ({ state })) },
    enrichment: { eligible_backlog: 0 },
    realistic_matching: { state_scenarios: 100, underserved_adopter_scenarios: [{ adopter_scenario: "Apartment cat household" }] },
    match_confidence: { raw_compatibility_ge_90: 0 },
  };
  const report = buildOperationsReport({ now, runId: "run-covered", coverage });
  assert.equal(report.systems.matching_coverage.public_dogs, 100);
  assert.ok(report.active_issues.some((issue) => issue.id === "coverage:underserved-scenarios" && issue.approval_required));
});

test("weekly briefing overlays only a validated current coverage report and preserves daily queue", () => {
  const daily = buildOperationsReport({ now, runId: "daily-run", sync, enrichment, logos, monitoring, coverage: unverifiedCoverage });
  const coverage = {
    report_version: 1, matcher_revision: "matcher", profile_set_version: "profiles", report_definition_revision: "definition",
    verification: { status: "verified", reference_timestamp: "2026-12-06T21:00:00.000Z" },
    nationwide_coverage: { public_dogs: 100, states_with_public_inventory: 40, zero_inventory_states: ["AK"], state_inventory: US_STATE_CODES.map((state) => ({ state })) },
    enrichment: { eligible_backlog: 0 },
    realistic_matching: { state_scenarios: 100, underserved_adopter_scenarios: [] },
    match_confidence: { raw_compatibility_ge_90: 0 },
  };
  const weekly = buildWeeklyFounderBriefing({ dailyReport: daily, coverage, now, runId: "weekly-run" });
  assert.equal(weekly.mode, "weekly");
  assert.equal(weekly.systems.matching_coverage.status, "verified");
  assert.equal(weekly.systems.matching_coverage.public_dogs, 100);
  assert.ok(weekly.active_issues.some((issue) => issue.id === "inventory-source:angels-among-us-pet-rescue"));
  assert.ok(!weekly.active_issues.some((issue) => issue.id === "coverage:inventory-unverified"));
});

test("verified sources resolve their own issue while unavailable subsystems do not erase history", () => {
  const first = buildOperationsReport({ now, runId: "run-a", sync, enrichment, logos, monitoring, coverage: unverifiedCoverage });
  const recoveredSync = { ...sync, generated_at: "2026-12-06T22:20:00.000Z", sources: sync.sources.map((row) => row.source === "Angels Among Us Pet Rescue" ? { ...row, status: "success", last_successful_sync_at: "2026-12-06T22:00:00.000Z", error_category: null } : row.source === "Woofs and Wags Dog Rescue" ? { ...row, status: "success", last_successful_sync_at: "2026-12-06T22:00:00.000Z", error_category: null } : row) };
  const recoveredMonitoring = { ...monitoring, checks: monitoring.checks.map((check) => check.name.includes("RescueGroups") ? { ...check, status: "pass" } : check) };
  const report = buildOperationsReport({ now, runId: "run-b", sync: recoveredSync, enrichment: null, logos: null, monitoring: recoveredMonitoring, coverage: unverifiedCoverage, previousState: first.state });
  assert.ok(!report.active_issues.some((issue) => issue.id === "inventory-source:angels-among-us-pet-rescue"));
  assert.ok(report.resolved_issues.some((issue) => issue.id === "inventory-source:angels-among-us-pet-rescue"));
  assert.ok(report.resolved_issues.some((issue) => issue.id === "inventory-source:woofs-and-wags-dog-rescue"));
  assert.ok(report.active_issues.some((issue) => issue.id === "logos:coverage-unavailable"));
});

test("queue stays bounded while retaining highest-priority issues when old inputs are unavailable", () => {
  const previousState = {
    schema_version: 1,
    generated_at: now.toISOString(),
    active_issues: Array.from({ length: MAX_ACTIVE_OPERATION_ISSUES }, (_, index) => ({
      id: `coverage:old-${index}`,
      system: "coverage",
      priority: "growth",
      category: "growth_opportunity",
      title: `Old issue ${index}`,
      detail: "Prior unresolved item.",
      recommended_action: "Review evidence.",
      existing_job: "Existing job",
      approval_required: false,
      escalation_required: false,
      consecutive_runs: 2,
      occurrences: 2,
      first_seen_at: now.toISOString(),
    })),
  };
  const report = buildOperationsReport({ now, runId: "bounded-queue", previousState });
  assert.equal(report.active_issues.length, MAX_ACTIVE_OPERATION_ISSUES);
  assert.ok(report.active_issues.some((issue) => issue.id === "inventory:sync-evidence-unavailable"));
  assert.equal(report.active_issues.at(-1).priority, "growth");
});

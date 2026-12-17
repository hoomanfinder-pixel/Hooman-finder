import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { US_STATE_CODES } from "./nationwideCoverageReport.mjs";
import { OPERATIONS_ARTIFACT_WORKFLOWS } from "./operationsArtifactProvenance.mjs";

const cliPath = fileURLToPath(new URL("./run-operations-coordinator.mjs", import.meta.url));

function writeJson(filename, value) {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, `${JSON.stringify(value)}\n`);
}

function createProvenance(input, runId, generatedAt) {
  const workflowFile = OPERATIONS_ARTIFACT_WORKFLOWS[input];
  return {
    workflow_file: workflowFile,
    workflow_id: "123",
    repository: "hoomanfinder-pixel/Hooman-finder",
    repository_id: 456,
    head_repository_id: 456,
    default_branch: "main",
    head_branch: "main",
    head_sha: "a".repeat(40),
    event: "schedule",
    run_id: String(runId),
    run_attempt: 1,
    run_created_at: new Date(Date.parse(generatedAt) - 20_000).toISOString(),
    artifact_name: `${input === "sync" ? "rescuegroups-sync-status" : input === "enrichment" ? "ai-enrichment-status" : input === "logos" ? "shelter-logo-status" : input === "coverage" ? "nationwide-coverage" : "operations-coordinator"}-${runId}-1`,
    artifact_created_at: new Date(Date.parse(generatedAt) + 5_000).toISOString(),
    size_in_bytes: 1024,
  };
}

function runCli(args) {
  execFileSync(process.execPath, [cliPath, ...args], {
    stdio: "ignore",
    env: { ...process.env, GITHUB_REPOSITORY: "hoomanfinder-pixel/Hooman-finder", GITHUB_REPOSITORY_ID: "456" },
  });
}

test("daily CLI assembles bounded sanitized inputs only when cross-run provenance matches", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hf-ops-daily-"));
  try {
    const generatedAt = new Date(Date.now() - 30_000).toISOString();
    const runIds = { sync: "1001", enrichment: "1002", logos: "1003", coverage: "1004", state: "1005" };
    const coverage = {
      report_version: 1, matcher_revision: "matcher", profile_set_version: "profiles", report_definition_revision: "definition",
      verification: { status: "verified", reference_timestamp: generatedAt },
      nationwide_coverage: { public_dogs: 75, states_with_public_inventory: 36, zero_inventory_states: ["AK"], state_inventory: US_STATE_CODES.map((state) => ({ state })) },
      enrichment: { eligible_backlog: 0 },
      realistic_matching: { state_scenarios: 10, underserved_adopter_scenarios: [{ adopter_scenario: "Apartment and cat household" }] },
      match_confidence: { raw_compatibility_ge_90: 0 },
    };
    const artifacts = {
      sync: { schema_version: 1, generated_at: generatedAt, run_id: runIds.sync, sources: [{ source: "Fixture Rescue", enabled: true, status: "success", last_successful_sync_at: generatedAt, inserted_count: 2, updated_count: 4, failed_count: 0 }] },
      enrichment: { schema_version: 1, generated_at: generatedAt, run_id: runIds.enrichment, database_run_id: "27a51cad-22e3-4bc1-843f-21ab9bacd160", status: "success", attempted: 4, updated: 4, failed: 0, backlog_remaining: 0, estimated_run_cost_usd: 0.001 },
      logos: { schema_version: 1, generated_at: generatedAt, run_id: runIds.logos, status: "success", counts: { discovered: 1, no_candidate: 0, fetch_failed: 0, broken: 0, rejected: 0, failed: 0 } },
      coverage,
      state: { schema_version: 1, generated_at: generatedAt, last_run_id: runIds.state, active_issues: [], resolved_issues: [] },
      monitoring: { checkedAt: generatedAt, checks: [
        ...["Production homepage", "Essential quiz", "Quiz-to-results journey", "Matched dog profile", "Official adoption destination", "Critical JavaScript exceptions"].map((name) => ({ name, status: "pass" })),
        { name: "RescueGroups sync workflow", status: "pass" },
      ] },
    };
    const sourceFiles = {};
    for (const key of ["sync", "enrichment", "logos", "coverage", "state", "monitoring"]) {
      const filename = path.join(root, `${key}.json`);
      writeJson(filename, artifacts[key]);
      sourceFiles[key] = filename;
    }
    const provenance = { schema_version: 1, sources: Object.fromEntries(Object.entries(runIds).map(([key, runId]) => [key, createProvenance(key, runId, generatedAt)])) };
    const provenancePath = path.join(root, "provenance.json");
    writeJson(provenancePath, provenance);
    const output = path.join(root, "daily-output");
    const now = new Date(Date.parse(generatedAt) + 10_000).toISOString();
    runCli([
      "--mode=daily", "--run-id=9000", `--now=${now}`,
      ...["sync", "enrichment", "logos", "coverage", "state", "monitoring"].map((key) => `--${key === "state" ? "state" : key}=${sourceFiles[key]}`),
      `--provenance=${provenancePath}`, "--provenance-required=sync,enrichment,logos,coverage,state", `--output=${output}`,
    ]);
    const report = JSON.parse(fs.readFileSync(path.join(output, "report.json"), "utf8"));
    assert.equal(report.systems.inventory.run_outcome, "complete");
    assert.equal(report.systems.inventory.dogs_inserted, 2);
    assert.equal(report.systems.matching_coverage.status, "verified");
    assert.equal(report.systems.matching_coverage.public_dogs, 75);
    assert.equal(report.systems.enrichment.estimated_run_cost_usd, 0.001);

    const rejectedManifest = { ...provenance, sources: { ...provenance.sources, sync: { ...provenance.sources.sync, head_branch: "untrusted" } } };
    writeJson(provenancePath, rejectedManifest);
    const rejectedOutput = path.join(root, "rejected-output");
    runCli([
      "--mode=daily", "--run-id=9001", `--now=${now}`,
      ...["sync", "enrichment", "logos", "coverage", "state", "monitoring"].map((key) => `--${key}=${sourceFiles[key]}`),
      `--provenance=${provenancePath}`, "--provenance-required=sync,enrichment,logos,coverage,state", `--output=${rejectedOutput}`,
    ]);
    const rejected = JSON.parse(fs.readFileSync(path.join(rejectedOutput, "report.json"), "utf8"));
    assert.equal(rejected.systems.inventory.status, "unverified");
    assert.equal(rejected.systems.inventory.dogs_inserted, null);
    assert.equal(rejected.systems.inventory.failed_sources, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("weekly CLI combines a trusted prior daily artifact with current verified coverage", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hf-ops-weekly-"));
  try {
    const generatedAt = new Date(Date.now() - 30_000).toISOString();
    const dailyReport = {
      schema_version: 1, generated_at: generatedAt, run_id: "2222", mode: "daily", inputs: {},
      systems: {
        inventory: { status: "current", run_outcome: "complete", enabled_sources: 1, successful_sources: 1, failed_sources: 0, disabled_sources: 0, dogs_inserted: 2, dogs_updated: 3 },
        enrichment: { status: "current", attempted: 2, updated: 2 }, logos: { status: "current", counts: { discovered: 1 } },
        monitoring: { status: "current", journey_status: "passed", failed_checks: 0 }, matching_coverage: { status: "unverified" }, coordinator_state: { status: "current", tracked_issues: 0 },
      },
      work_completed: { dogs_inserted: 2, dogs_updated: 3, enrichment_attempted: 2, enrichment_updated: 2, monitoring_journey: "passed", matching_coverage: "unverified" },
      active_issues: [], resolved_issues: [], state: { schema_version: 1, generated_at: generatedAt, last_run_id: "2222", active_issues: [], resolved_issues: [] },
    };
    const coverage = {
      report_version: 1, matcher_revision: "matcher", profile_set_version: "profiles", report_definition_revision: "definition",
      verification: { status: "verified", reference_timestamp: generatedAt },
      nationwide_coverage: { public_dogs: 75, states_with_public_inventory: 36, zero_inventory_states: [], state_inventory: US_STATE_CODES.map((state) => ({ state })) },
      enrichment: { eligible_backlog: 0 }, realistic_matching: { state_scenarios: 10, underserved_adopter_scenarios: [] }, match_confidence: { raw_compatibility_ge_90: 0 },
    };
    const dailyPath = path.join(root, "report.json");
    const coveragePath = path.join(root, "coverage.json");
    writeJson(dailyPath, dailyReport);
    writeJson(coveragePath, coverage);
    const provenancePath = path.join(root, "provenance.json");
    writeJson(provenancePath, { schema_version: 1, sources: { daily: createProvenance("daily", "2222", generatedAt) } });
    const output = path.join(root, "weekly-output");
    runCli(["--mode=weekly", "--run-id=3333", `--now=${new Date().toISOString()}`, `--daily=${dailyPath}`, `--coverage=${coveragePath}`, `--provenance=${provenancePath}`, "--provenance-required=daily", `--output=${output}`]);
    const weekly = JSON.parse(fs.readFileSync(path.join(output, "report.json"), "utf8"));
    assert.equal(weekly.mode, "weekly");
    assert.equal(weekly.systems.matching_coverage.status, "verified");
    assert.equal(weekly.work_completed.dogs_inserted, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

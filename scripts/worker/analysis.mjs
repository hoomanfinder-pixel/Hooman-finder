import { getCoverageReportRevisions, isValidAggregateCoverageReport } from "../nationwideCoverageReport.mjs";
import { verifyOperationsArtifactProvenance } from "../operationsArtifactProvenance.mjs";
import { buildRealisticMatchProfiles } from "../realistic-match-profiles.mjs";
import { readFileSync } from "node:fs";

const config = name => JSON.parse(readFileSync(new URL("../../operations/" + name + ".json", import.meta.url)));
export const policy = Object.freeze(config("policy"));
export const backlog = config("backlog");
const profiles = buildRealisticMatchProfiles();
const labels = new Set(profiles.map(p => p.archetype));
const revisions = getCoverageReportRevisions();
export const artifactKey = ["nationwide-coverage-v1", ...Object.values(revisions).slice(1).map(v => v.slice(0,12))].join("-");
export function requireValid(condition) {
  if (!condition) throw new Error("Worker validation failed");
}
const sum = (rows, key) => rows.reduce((n, row) => n + row[key], 0);
const count = n => Number.isSafeInteger(n) && n >= 0 && n < 1e8;

export function validate({ report, metadata: m }, now) {
  requireValid(verifyOperationsArtifactProvenance(report, m, {
    input: "coverage", repository: policy.repository, repositoryId: policy.repositoryId, now,
  }).valid && m.workflow_id === policy.workflowId && m.default_branch === "main");
  requireValid(/^\d{1,16}$/.test(m.run_id) && Number.isSafeInteger(m.run_attempt) && m.run_attempt > 0);
  requireValid(m.artifact_name === [artifactKey, m.run_id, m.run_attempt].join("-"));
  requireValid(isValidAggregateCoverageReport(report) &&
    Object.entries(revisions).every(([k,v]) => report[k] === v));
  const timestamp = Date.parse(report.verification.reference_timestamp);
  requireValid(timestamp <= now && now - timestamp <= policy.maxAgeHours * 3600000);
  const { nationwide_coverage: c, realistic_matching: s } = report;
  const rows = c.state_inventory;
  for (const row of rows) {
    const { public_dogs: dogs, active_sources: sources, scenario_count: total,
      scenarios_without_eligible_dogs: empty, scenarios_without_suitable_matches: poor,
      scenarios_without_strong_matches: weak } = row;
    requireValid([dogs,sources,empty,poor,weak].every(count) && sources <= dogs &&
      total === profiles.length && empty <= poor && poor <= weak && weak <= total &&
      (dogs > 0 || empty === total));
  }
  const covered = rows.filter(r => r.public_dogs > 0);
  requireValid(c.public_dogs === sum(rows,"public_dogs") && c.public_dogs === report.verification.public_dog_rows &&
    covered.length === c.states_with_public_inventory && 50 - covered.length === c.states_with_zero_public_inventory &&
    s.state_scenarios === 50 * profiles.length && s.state_scenarios_without_suitable_matches === sum(rows,"scenarios_without_suitable_matches"));
  return { key: m.run_id + "-" + m.run_attempt, timestamp, rows, covered, scenarios: s.underserved_adopter_scenarios };
}

export function analyze(type, {key, timestamp, rows, covered, scenarios}) {
  const total = sum(covered,"scenario_count");
  const poor = sum(covered,"scenarios_without_suitable_matches");
  const empty = sum(covered,"scenarios_without_eligible_dogs");
  const missing = rows.filter(r => !r.public_dogs).map(r => r.state).sort();
  const lines = [
    "Verified at " + new Date(timestamp).toISOString() + " from [coverage run " + key + "](https://github.com/" +
      policy.repository + "/actions/runs/" + key.split("-")[0] + ").",
    sum(covered,"public_dogs") + " public dogs in " + covered.length + "/50 placement states. " +
      missing.length + " states have no inventory.",
    missing.length * profiles.length + " profile/state combinations lack inventory. Among the " + total +
      " in represented states, " + poor + " lack a Good or Strong fit. " + empty +
      " have no eligible dog and " + (poor - empty) + " have eligible dogs below the suitable tiers.",
  ];
  if (type === "coverage") {
    lines.push("**Zero inventory**  " + (missing.join(", ") || "None"),
      "### Represented states ranked by missed suitable matches",
      "| State | Dogs | Sources | No eligible dog | No suitable match |\n|---|---:|---:|---:|---:|\n" +
      [...covered].sort((a,b) => b.scenarios_without_suitable_matches - a.scenarios_without_suitable_matches ||
        a.state.localeCompare(b.state)).map(r => "| " + [r.state,r.public_dogs,r.active_sources,
          r.scenarios_without_eligible_dogs,r.scenarios_without_suitable_matches + "/" + r.scenario_count].join(" | ") + " |").join("\n"));
    const leads = missing.filter(s => ["WA","MD"].includes(s));
    if (leads.length) lines.push("**HF-006**  " + leads.join(" and ") +
      " overlap the government dataset leads in #44. Verify rights, adoptable status, placement, duplicates and withdrawal handling before considering a pilot. A catalog entry does not prove usable inventory.");
    const gaps = covered.filter(r => r.scenarios_without_eligible_dogs > 0).map(r => r.state);
    if (gaps.length) lines.push("**HF-007**  Check hard eligibility constraints first in " + gaps.join(", ") +
      ". For eligible dogs below the tiers, compare evidence completeness and fit using synthetic fixtures. Keep safety exclusions intact.");
  } else {
    requireValid(type === "scenario-audit" && Array.isArray(scenarios) && scenarios.length <= labels.size);
    requireValid(new Set(scenarios.map(r => r.adopter_scenario)).size === scenarios.length);
    lines.push("### Regression cases from the reported underserved profiles");
    for (const r of [...scenarios].sort((a,b) =>
      b.covered_scenarios_without_suitable_matches - a.covered_scenarios_without_suitable_matches)) {
      const { adopter_scenario: label, state_scenarios_with_inventory: n,
        covered_scenarios_without_eligible_dogs: none, covered_scenarios_without_suitable_matches: misses,
        covered_scenarios_without_strong_matches: weak } = r;
      requireValid(labels.has(label) && [n,none,misses,weak].every(count) && none <= misses &&
        misses <= weak && weak <= n && n === covered.length * profiles.filter(p => p.archetype === label).length);
      lines.push("- " + label + " — " + misses + "/" + n + " without suitable matches, " + none +
        " with no eligible dogs, " + weak + " without Strong matches.");
    }
    lines.push("Start with the highest missed counts. Replay the eight synthetic size and age variants with missing, confirmed and conflicting household evidence. Assert that missing facts never become confirmations and unsafe cases stay excluded. Compare eligible and suitable counts separately before proposing changes. Counts describe simulated profiles, not user demand.");
  }
  return lines.join("\n\n");
}

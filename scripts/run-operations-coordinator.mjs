import { recoveringRead } from "./incidentTimeline.mjs";
import { readPublic } from "./publicContainment.mjs";
import { applyIncidentPolicy, weeklyTotals } from "./productionIncidents.mjs";
import fs from "node:fs";
import path from "node:path";
import { inventoryBriefing, buildOperationsReport, buildWeeklyFounderBriefing, MAX_OPERATIONS_INPUT_BYTES, renderOperationsSummary } from "./operationsCoordinator.mjs";
import { verifyOperationsArtifactProvenance } from "./operationsArtifactProvenance.mjs";

import { prioritize, expansionLines, progressLines, privateProgress, usageLines } from "./expansionPriorities.mjs";
import { qualityLines } from "./nationwideCoverageReport.mjs";
const args = Object.fromEntries(process.argv.slice(2).map((argument) => {
  const match = argument.match(/^--([a-z-]+)=(.*)$/);
  if (!match) throw new Error(`Invalid argument: ${argument}`);
  return [match[1], match[2]];
}));

function readJson(filename) {
  if (!filename) return null;
  const resolved = path.resolve(filename);
  let stat;
  try { stat = fs.lstatSync(resolved); } catch (error) {
    if (error?.code === "ENOENT") return null;
    return { __artifact_error: "unreadable_file" };
  }
  if (!stat.isFile() || stat.size > MAX_OPERATIONS_INPUT_BYTES) return { __artifact_error: "oversized_or_nonregular_file" };
  try { return JSON.parse(fs.readFileSync(resolved, "utf8")); }
  catch { return { __artifact_error: "malformed_json" }; }
}

function verifyRequiredArtifacts(artifacts, provenance, requiredInputs) {
  const required = String(requiredInputs || "").split(",").map((value) => value.trim()).filter(Boolean);
  if (!required.length) return artifacts;
  const sourceMetadata = provenance?.schema_version === 1 && typeof provenance === "object" && !provenance.__artifact_error
    ? provenance.sources || {}
    : {};
  for (const input of required) {
    if (!Object.hasOwn(artifacts, input) || artifacts[input] === null) continue;
    const result = verifyOperationsArtifactProvenance(artifacts[input], sourceMetadata[input], {
      input,
      repository: process.env.GITHUB_REPOSITORY || null,
      repositoryId: process.env.GITHUB_REPOSITORY_ID || null,
    });
    if (!result.valid) {
      process.stderr.write(`Operations input rejected (${input}: ${result.reason}).\n`);
      artifacts[input] = { __artifact_error: `invalid_provenance_${result.reason}` };
    }
  }
  return artifacts;
}

function writePrivateJson(filename, value) {
  const resolved = path.resolve(filename);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(resolved, 0o600);
}

const now = args.now ? new Date(args.now) : new Date();
const runId = args["run-id"] || process.env.GITHUB_RUN_ID || `local-${Date.now()}`;
const mode = args.mode || "daily";
const provenance = readJson(args.provenance);
const artifacts = verifyRequiredArtifacts({
  sync: readJson(args.sync),
  enrichment: readJson(args.enrichment),
  logos: readJson(args.logos),
  monitoring: readJson(args.monitoring),
  coverage: readJson(args.coverage),
  state: readJson(args.state),
  daily: readJson(args.daily),
}, provenance, args["provenance-required"]);
const gate = mode === "daily" && args.incidents === "production";
async function dailyReport() {
  const report = buildOperationsReport({
    now, runId, mode,
    sync: artifacts.sync,
    enrichment: artifacts.enrichment,
    logos: artifacts.logos,
    monitoring: artifacts.monitoring,
    coverage: artifacts.coverage,
    previousState: artifacts.state,
  });
  if (!gate) return report;
  const meta = provenance?.sources;
  const trusted = args["provenance-required"]?.split(",") || [];
  const verified = (key, id) => trusted.includes(key) && typeof id === "string" &&
    id === meta?.[key]?.run_id && meta[key].default_branch === "main" &&
    report.inputs[key === "sync" ? "inventory" : "coordinator_state"] === "current";
  const sync = verified("sync", artifacts.sync?.run_id) &&
    artifacts.sync.repository === process.env.GITHUB_REPOSITORY &&
    artifacts.sync.head_sha === meta.sync.head_sha && artifacts.sync.run_attempt === meta.sync.run_attempt ? artifacts.sync : null;
  report.private_refresh = privateProgress(sync);
  const retries=[];
  let readError;
  const snapshot = await readPublic(process.env, recoveringRead(fetch,retries),
    sync?.repository === "hoomanfinder-pixel/Hooman-finder" ? sync.head_sha : null).catch(error=>{
      readError=error.message;
      return null;
    });
  applyIncidentPolicy(report, { snapshot, sync, retries, readError, previousState: verified("state", artifacts.state?.last_run_id) ? artifacts.state : null,
    monitoring: report.inputs.monitoring === "current" ? artifacts.monitoring : null,
    now: Date.now(), runId, attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
    acknowledgements: process.env.MONITOR_ACKNOWLEDGEMENTS });
  return report;
}

const report = mode === "weekly"
  ? buildWeeklyFounderBriefing({ dailyReport: artifacts.daily, coverage: artifacts.coverage, now, runId })
  : await dailyReport();

if (mode === "weekly" && args.inventory) {
  report.inventory_briefing = inventoryBriefing(readJson(args.inventory), runId, process.env.GITHUB_RUN_ATTEMPT || "1");
}
const quality = mode === "weekly" && report.systems.matching_coverage.status === "verified"
  ? qualityLines(artifacts.coverage) : [];
const expansion = [];
if (quality.length) {
  const seed = JSON.parse(fs.readFileSync(new URL("./nationalLeadTotals.json", import.meta.url), "utf8"));
  const priorities = prioritize(seed, artifacts.coverage);
  report.expansion = {historical_screen:seed, priorities};
  expansion.push(...expansionLines(seed, priorities));
}
if (mode==="weekly") {
  report.scheduler_usage = readJson(args.usage);
  expansion.push(...usageLines(report.scheduler_usage));
}
const progress = mode==="daily" || report.daily_report_status==="current" ? progressLines(report.private_refresh) : [];
const summary = [renderOperationsSummary(report),...progress,...expansion,...quality].join("\n");
const output = path.resolve(args.output || "operations-output");
fs.mkdirSync(output, { recursive: true });
writePrivateJson(path.join(output, "state.json"), report.state);
writePrivateJson(path.join(output, "report.json"), report);
fs.writeFileSync(path.join(output, "report.md"), `${summary}\n`, { mode: 0o600 });
fs.chmodSync(path.join(output, "report.md"), 0o600);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
process.stdout.write(`${summary}\n`);

if (gate) {
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, "recoveries=" + report.incidents.recoveries.length + "\n");
  }
  if (report.incidents.alert !== false) {
    if (process.env.GITHUB_ACTIONS === "true" && report.incidents.classification === "contained" && report.state.incident_timeline.annotate) {
      // Keep provider data and acknowledgement IDs out of annotations.
      console.error("::error title=RescueGroups freshness::The adoption journey passed. Unverified empty rosters remain quarantined. Review the affected sources in the daily summary.");
    }
    process.exitCode = 1;
  }
}

if (mode === "weekly" && args.digest === "weekly" && process.env.GITHUB_OUTPUT) {
  const totals = weeklyTotals(artifacts.daily, Date.now());
  fs.appendFileSync(process.env.GITHUB_OUTPUT, "totals=" + totals + "\n");
}

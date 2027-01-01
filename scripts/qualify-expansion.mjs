import fs from "node:fs";
import path from "node:path";
import { createHmac, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { MINIMUM_MINUTES } from "./pilot-observations.cjs";
import { assertPrivateOutput, validateSelection } from "./dry-run-rescuegroups-pilot.cjs";
import { fetchSafely } from "./shelter-logo-validator.cjs";
import { DAY, probeBudget } from "./inventoryProviders.mjs";
import { checkScope, qualify, rank } from "./expansionQualification.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
const fail = code => { throw Error(code); };

export function privatePath(file) {
  const target = assertPrivateOutput(file, root);
  if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) fail("unsafe_path");
  let ancestor = target;
  while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
  ancestor = fs.realpathSync(ancestor);
  while (ancestor !== path.dirname(ancestor)) {
    if (fs.existsSync(path.join(ancestor, ".git"))) fail("unsafe_repository_path");
    ancestor = path.dirname(ancestor);
  }
  return target;
}

// Offline comparison only. Never sum gains across organizations.
export function compareBatches(dirs, output) {
  if (!dirs.length || !output) fail("ranking_paths_required");
  const reports = dirs.map(dir => json(privatePath(path.join(dir, "ranked.json"))));
  const { baseline, coverage_at } = reports[0];
  const now = Date.now();
  const fresh = stamp => Date.parse(stamp) <= now && Date.parse(stamp) > now - DAY;
  if (!fresh(coverage_at) || reports.some(report => report.mode !== "read_only" ||
      report.baseline !== baseline || report.coverage_at !== coverage_at || !fresh(report.generated_at) ||
      !report.candidates?.length)) fail("incompatible_rankings");
  const candidates = rank(reports.flatMap(report => report.candidates));
  if (new Set(candidates.map(row => row.org_id)).size !== candidates.length) fail("duplicate_ranking");
  const report = { mode: "comparison_only", generated_at: new Date(now).toISOString(), coverage_at, baseline, candidates };
  fs.writeFileSync(privatePath(output), JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  return { ranked: candidates.length };
}

export function options(argv) {
  const args = {};
  for (const flag of argv) {
    const match = flag.match(/^--(env|policy|out|coverage|org-ids|staged-selection|inspect-staged|interval-minutes|refresh-staged)=(.+)$/);
    if (!match || args[match[1]]) fail("invalid_argument");
    args[match[1]] = match[2];
  }
  if (!args.out || !args.policy || !args["org-ids"]) fail("required_out_policy_org_ids");
  if (args["refresh-staged"] && args["refresh-staged"] !== "true") fail("invalid_refresh_staged_flag");
  if (args["refresh-staged"] && (args["staged-selection"] || args["inspect-staged"] || args["interval-minutes"] || args["org-ids"].split(",").length !== 1)) fail("invalid_refresh_staged_scope");
  return args;
}

export function safeReason(error) {
  if (error?.code === "EEXIST") return "locked_or_output_exists";
  if (error?.code === "ENOENT") return "input_missing";
  if (error?.name === "IncompleteRosterError") return "incomplete_roster";
  if (error?.message === "Public inventory query failed.") return "anonymous_inventory_failed";
  if (error?.message === "fetch failed") return "network_failed";
  return /^[a-z][a-z0-9_]{1,79}$/.test(error?.message) ? error.message : "operation_failed";
}

export function checkpointBudget(state, save, read, now = Date.now) {
  const counts = state.budget;
  const budget = probeBudget(async (url, options) => {
    const remaining = 90000 - (now() - counts.start);
    if (remaining <= 0) fail("probe_budget");
    return (read || fetchSafely)(url, { ...options, timeoutMs: Math.min(remaining, options.timeoutMs) });
  }, now);
  async function get(url, ...args) {
    const host = new URL(url).hostname;
    if (counts.blocked.includes(host)) fail("host_blocked");
    counts.start ??= now();
    if (counts.calls >= 64 || now() - counts.start >= 90000) fail("probe_budget");
    counts.calls++;
    save("state", state);
    try {
      return await budget.get(url, ...args);
    } catch (error) {
      if (/^http_(401|403|429|503)$/.test(error.message)) {
        counts.blocked.push(host);
        save("state", state);
      }
      throw error;
    }
  }
  return { get, calls: () => counts.calls };
}

export async function run(args, deps = {}) {
  const ids = args["org-ids"].split(",");
  const policyFile = privatePath(args.policy);
  if (fs.statSync(policyFile).mode & 0o077) fail("policy_requires_private_permissions");
  const policy = json(policyFile);
  checkScope(policy, ids);
  const env = args.env ? dotenv.parse(fs.readFileSync(args.env)) : process.env;
  if (!env.RESCUEGROUPS_API_KEY) fail("missing_configuration_rescuegroups_api_key");
  const inspect = Boolean(args["inspect-staged"]);
  if (inspect && (args["staged-selection"] || args["interval-minutes"] || ids.length !== 1)) fail("invalid_inspection_scope");
  const priorPath = args["staged-selection"] || args["inspect-staged"];
  const previous = priorPath && json(privatePath(priorPath));
  if (inspect && !previous) fail("staged_selection_required");
  const intervalMinutes = Number(args["interval-minutes"]);
  if (args["staged-selection"] && (!previous || ids.length !== 1 || !Number.isSafeInteger(intervalMinutes) || intervalMinutes < MINIMUM_MINUTES))
    fail("single_staged_selection_and_interval_required");
  if (!previous && args["interval-minutes"]) fail("staged_selection_required");
  const sign = (value, staged = previous) => createHmac("sha256", env.RESCUEGROUPS_API_KEY)
    .update(JSON.stringify(["expansion-v1", ids, env.VITE_SUPABASE_URL, policy, ...(staged ? [previous, inspect ? "inspection" : intervalMinutes] : []), value])).digest("hex");
  let originalState;
  if (previous) validateSelection(previous);
  if (previous && !inspect) {
    const file = privatePath(path.join(path.dirname(priorPath), "state.json"));
    const saved = json(file);
    originalState = saved.state;
    const stamp = Date.parse(previous.generated_at);
    const original = originalState.selections?.[ids[0]];
    if (saved.signature !== sign(originalState, false) || originalState.stage !== "complete" ||
        !Number.isSafeInteger(originalState.started) || originalState.started > stamp ||
        Date.now() - originalState.started >= DAY || previous.selected.length !== 1 ||
        String(previous.selected[0].org_id) !== ids[0] ||
        (original ? JSON.stringify(original) !== JSON.stringify(previous) :
          !(stamp <= originalState.budget.start && originalState.budget.start - stamp <= 90000)))
      fail("original_checkpoint_mismatch");
  }
  const dir = privatePath(args.out);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.statSync(dir);
  if (!stat.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid()) fail("unsafe_directory");
  const file = key => privatePath(path.join(dir, key + ".json"));
  const lock = path.join(dir, ".lock");
  fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  try {
    let state = { started: Date.now(), stage: "start", proofs: {}, budget: { calls: 0, blocked: [] } };
    if (fs.existsSync(file("state"))) {
      const saved = json(file("state"));
      if (saved.signature !== sign(saved.state)) fail("checkpoint_mismatch");
      state = saved.state;
      if (state.started > Date.now() || Date.now() - state.started >= DAY) fail("checkpoint_expired");
    } else if (fs.readdirSync(dir).some(name => name !== ".lock")) fail("output_not_empty");
    function save(key, data) {
      const target = file(key);
      const temporary = target + "." + randomUUID();
      const payload = key === "state" ? { state: data, signature: sign(data) } : data;
      fs.writeFileSync(temporary, JSON.stringify(payload, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      fs.renameSync(temporary, target);
    }
    const cached = fs.existsSync(file("coverage")) ? file("coverage") : args.coverage;
    let coverage;
    if (cached && fs.existsSync(cached)) {
      try { coverage = json(cached); }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
    // Invalidate the previous result before rechecking any live evidence.
    for (const key of ["ranked", "observations", ...ids.flatMap(id => [id + "-qualification", id + "-selection"])])
      if (fs.existsSync(file(key))) fs.unlinkSync(file(key));
    delete state.failure;
    try {
      return await qualify({ ids, policy, env, coverage, previous, originalState, intervalMinutes, inspect,
        refreshStaged: args["refresh-staged"] === "true", save, state, request: deps.request,
        probes: checkpointBudget(state, save, deps.read, deps.now) });
    } catch (error) {
      state.failure = safeReason(error);
      save("state", state);
      throw error;
    }
  } finally {
    fs.unlinkSync(lock);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    const result = argv[0] === "--rank" ? compareBatches(argv.slice(2), argv[1]) : await run(options(argv));
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ qualification: "failed_closed", reason: safeReason(error) }));
    process.exitCode = 1;
  }
}

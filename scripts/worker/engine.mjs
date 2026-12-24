import { analyze, backlog, policy, requireValid, validate } from "./analysis.mjs";

import { publication, due, validBaseline, trendReport } from "./trend.mjs";

const grants = new Map([["HF-005","coverage"],["HF-007","scenario-audit"],["HF-013","inventory-trend"]]);
const exact = (value, fields) => Object.keys(value).sort().join(" ") === fields.split(" ").sort().join(" ");
const numeric = s => typeof s === "string" && /^\d{1,16}$/.test(s);
const evidence = s => typeof s === "string" && /^(unavailable|\d{1,16}-\d{1,6})$/.test(s);
const resultCodes = ["running","failed","completed","interrupted","idle","circuit-open"];
// Release evidence is fixed in the reviewed manifest. These IDs never acquire handlers.
const releases = new Set(["HF-001", "HF-002"]);
const taskIds = backlog.map(t => t.id);
const fresh = status => ({status, attempts:0, evidence:"unavailable"});

export function initial() {
  return { version:2, baseline:null, reserved:null,
    archived:Object.fromEntries(resultCodes.slice(1).map(code => [code,0])), run:"0", missingAttempts:0, latest:0, modelCents:0, history:[], tasks:Object.fromEntries(
    backlog.map(t => [t.id, fresh(t.status)])) };
}

export function restore(saved) {
  if (saved.version === 1) {
    requireValid(exact(saved,"version run modelCents missingAttempts latest history tasks") &&
      exact(saved.tasks,taskIds.filter(id => id !== "HF-013").join(" ")));
    const defaults = initial();
    saved = {...defaults,...saved,version:2,tasks:{...defaults.tasks,...saved.tasks}};
  }
  // Accept only the original unattempted blocked entries from the v1/v2 ledger.
  for (const id of releases) {
    const old = saved.tasks[id];
    if (old?.status === "blocked") {
      requireValid(exact(old,"status attempts evidence") && old.attempts === 0 && old.evidence === "unavailable");
      saved.tasks[id] = fresh("completed");
    }
  }
  check(saved);
  return saved;
}

// State can report progress. Only reviewed code and the checked-in manifest grant authority.
export function check(state) {
  requireValid(policy.version === 1 && policy.modelEnabled === false && policy.modelBudgetCents === 0);
  requireValid(exact(state,"version run modelCents missingAttempts latest history tasks baseline reserved archived") && state.version === 2 &&
    validBaseline(state.baseline) && validBaseline(state.reserved) &&
    exact(state.archived,resultCodes.slice(1).join(" ")) &&
    Object.values(state.archived).every(n => Number.isSafeInteger(n) && n >= 0) &&
    Number.isSafeInteger(state.latest) && state.latest >= 0 && Number.isInteger(state.missingAttempts) &&
    state.missingAttempts >= 0 && state.missingAttempts <= policy.maxAttemptsPerSnapshot && numeric(state.run) && state.modelCents === 0 && exact(state.tasks,taskIds.join(" ")));
  requireValid(new Set(taskIds).size === 13 && Array.isArray(state.history) && state.history.length <= policy.maxHistory);
  for (const h of state.history) {
    requireValid(exact(h,"run id at result evidence") && numeric(h.run) &&
      (h.id === null || grants.has(h.id)) && resultCodes.includes(h.result) && evidence(h.evidence) &&
      Number.isSafeInteger(h.at) && h.at > 0);
  }
  for (const t of backlog) {
    const item = state.tasks[t.id];
    requireValid(exact(item,"status attempts evidence") && evidence(item.evidence) &&
      Number.isInteger(item.attempts) && item.attempts >= 0 && item.attempts <= policy.maxAttemptsPerSnapshot);
    if (releases.has(t.id)) {
      requireValid(!grants.has(t.id) && t.status === "completed" && t.approval === null &&
        item.status === "completed" && !item.attempts && item.evidence === "unavailable");
    } else if (!grants.has(t.id)) {
      requireValid(t.approval && t.status === "blocked" && item.status === "blocked" && !item.attempts);
    } else {
      requireValid(t.approval === null && t.status === "ready" && grants.get(t.id) === t.type &&
        policy.allowed[t.id] === t.type && ["ready","running","failed","completed"].includes(item.status));
      requireValid((item.status === "ready") === (item.attempts === 0));
    }
  }
  const trend = state.tasks["HF-013"];
  if (trend.status !== "ready") {
    requireValid(state.reserved && trend.evidence === state.reserved.at + "-1");
  }
  const last = state.history.at(-1);
  requireValid(last ? last.run === state.run : state.run === "0");
  const running = taskIds.filter(id => state.tasks[id].status === "running");
  if (last?.result === "running" && last.evidence !== "unavailable") {
    requireValid(running.length === 1 && running[0] === last.id && state.tasks[last.id].evidence === last.evidence);
  } else {
    requireValid(!running.length);
  }
  const dependent = state.tasks["HF-007"];
  if (dependent.status !== "ready") {
    const parent = state.tasks["HF-005"];
    requireValid(parent.status === "completed" && dependent.evidence === parent.evidence);
  }
}

// Export-only handoff. No prompts, arbitrary paths, provider content or response executor.
export function engineeringRequest(id) {
  requireValid(id === "HF-009");
  return Object.freeze({version:1, id, operation:"fixture-accessibility-review",
    inputs:"public-synthetic-only", output:"untrusted-diff-for-human-review",
    budgetCents:0, enabled:false});
}

function record(state, id, result, at, key) {
  state.history.push({run:state.run, id, result, at, evidence:key});
  if (state.history.length > policy.maxHistory) {
    const removed = state.history.shift();
    requireValid(removed.result !== "running");
    state.archived[removed.result]++;
  }
}

export function prepare(state, data, run, now) {
  check(state);
  requireValid(numeric(run) && !state.history.some(h => h.run === run));
  const key = data?.key ?? "unavailable";
  requireValid(evidence(key));
  const previous = state.history.at(-1);
  if (previous?.result === "running") previous.result = "interrupted";
  for (const [id,item] of Object.entries(state.tasks)) {
    if (item.status === "running") {
      item.status = "failed";
      requireValid(previous?.id === id);
    }
  }
  state.run = run;
  // Missing inputs have their own retry counter. Never erase a completed snapshot.
  if (data) {
    requireValid(data.timestamp >= state.latest);
    state.latest = data.timestamp;
    state.missingAttempts = 0;
  } else if (state.missingAttempts >= policy.maxAttemptsPerSnapshot) {
    record(state,null,"circuit-open",now,key);
    return;
  }
  if (!data) state.missingAttempts++;
  const queue = backlog.filter(t => grants.has(t.id)).sort((a,b) => a.priority-b.priority);
  for (const task of queue) {
    const isTrend = task.id === "HF-013";
    let taskKey = key;
    if (isTrend) {
      if (!data?.publication) continue;
      const current = data.publication;
      if (!due(current,state.reserved)) {
        if (state.tasks[task.id].status === "completed") continue;
        // Preserve the attempt budget across identical publications.
        taskKey = state.reserved.at + "-1";
      } else {
        taskKey = current.at + "-1";
      }
    }
    const item = state.tasks[task.id];
    if (task.depends.some(id => state.tasks[id].status !== "completed" || state.tasks[id].evidence !== key)) continue;
    if (data && item.evidence === taskKey && item.status === "completed") continue;
    if (data && item.evidence === taskKey && item.attempts >= policy.maxAttemptsPerSnapshot) {
      record(state,null,"circuit-open",now,key);
      return;
    }
    if (data) {
      if (item.evidence !== taskKey) {
        if (isTrend) state.reserved = data.publication;
        Object.assign(item,fresh("ready"),{evidence:taskKey});
        for (const child of queue.filter(t => t.id !== "HF-013" && t.depends.includes(task.id))) {
          state.tasks[child.id] = fresh("ready");
        }
      }
      item.status = "running";
      item.attempts++;
    }
    record(state,task.id,"running",now,taskKey);
    return;
  }
  record(state,null,"idle",now,key);
}

export function finish(state, data, run, now) {
  check(state);
  const entry = state.history.at(-1);
  requireValid(state.run === run && entry.run === run);
  const {id,evidence:key} = entry;
  let delivery = "";
  if (entry.result === "running") {
    const item = state.tasks[id];
    requireValid(grants.has(id) && (key === "unavailable" ||
      (item.status === "running" && item.evidence === key)));
    try {
      requireValid(data && now >= entry.at && now - entry.at <= policy.deadlineSeconds * 1000);
      if (id === "HF-013") {
        requireValid(state.tasks["HF-005"].evidence === data.key &&
          !due(data.publication,state.reserved));
        delivery = trendReport(data,state.baseline);
        state.baseline = data.publication;
      } else {
        requireValid(key === data.key);
        delivery = analyze(grants.get(id),data);
      }
      entry.result = "completed";
    } catch {
      entry.result = "failed";
    }
    if (key !== "unavailable") item.status = entry.result;
  }
  const repeated = key === "unavailable" ? state.missingAttempts > 1 : state.tasks[id]?.attempts > 1;
  const failed = ["failed","circuit-open"].includes(entry.result);
  const summary = [
    "# Founder operations report",
    new Date(now).toISOString() + " · Run " + run + " · Policy v1",
    "## " + (id ?? "Queue") + " — " + entry.result,
    delivery || (failed ? (repeated ? "Repeated incident. " : "") +
      "No new verified deliverable. Inspect audit provenance, compatibility and retry history." :
      "No eligible work remains on this snapshot. Await a fresh publication or verified audit."),
    "Checks include policy, state and evidence validation. " +
      (data ? "Aggregate checks passed." : "Evidence unavailable or invalid."),
    data && !data.publication ? "Daily publication unavailable or stale. Trend deferred." : "",
    "Model calls and model spend remain zero. Paid budget $0.",
    "## Current snapshot",
    ...[...grants.keys()].map(task => {
      const item = state.tasks[task];
      return "- " + task + " — " + item.status + ", attempts " + item.attempts + ", evidence " + item.evidence;
    }),
    "Unverified evidence attempts since the last verified snapshot — " + state.missingAttempts + ".",
    "Older transitions summarized outside the recent history — " +
      Object.entries(state.archived).map(([code,n]) => code + " " + n).join(", ") + ".",
    "## Completed releases",
    ...backlog.filter(t => releases.has(t.id)).map(t => "- " + t.id + " — " + t.evidence),
    "## Blockers and approvals",
    ...backlog.filter(t => t.approval).sort((a,b) => a.priority-b.priority).map(t => "- " + t.id + " — " + t.approval),
  ].join("\n\n") + "\n";
  return {summary,failed};
}

export function readEvidence(input,now) {
  try {
    const value = validate(input,now);
    // A missing daily publication cannot invalidate an independent weekly audit.
    if (input.publication) {
      try { value.publication = publication(input.publication,now); } catch { value.publication = null; }
    }
    return value;
  } catch { return null; }
}

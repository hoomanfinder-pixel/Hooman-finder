import { analyze, backlog, policy, requireValid, validate } from "./analysis.mjs";

const grants = new Map([["HF-005","coverage"],["HF-007","scenario-audit"]]);
const exact = (value, fields) => Object.keys(value).sort().join(" ") === fields.split(" ").sort().join(" ");
const numeric = s => typeof s === "string" && /^\d{1,16}$/.test(s);
const evidence = s => typeof s === "string" && /^(unavailable|\d{1,16}-\d{1,6})$/.test(s);
const resultCodes = ["running","failed","completed","interrupted","idle","circuit-open"];
const taskIds = backlog.map(t => t.id);
const fresh = status => ({status, attempts:0, evidence:"unavailable"});

export function initial() {
  return { version:1, run:"0", missingAttempts:0, latest:0, modelCents:0, history:[], tasks:Object.fromEntries(
    backlog.map(t => [t.id, fresh(t.status)])) };
}

// State can report progress. Only reviewed code and the checked-in manifest grant authority.
export function check(state) {
  requireValid(policy.version === 1 && policy.modelEnabled === false && policy.modelBudgetCents === 0);
  requireValid(exact(state,"version run modelCents missingAttempts latest history tasks") && state.version === 1 &&
    Number.isSafeInteger(state.latest) && state.latest >= 0 && Number.isInteger(state.missingAttempts) &&
    state.missingAttempts >= 0 && state.missingAttempts <= policy.maxAttemptsPerSnapshot && numeric(state.run) && state.modelCents === 0 && exact(state.tasks,taskIds.join(" ")));
  requireValid(new Set(taskIds).size === 12 && Array.isArray(state.history) && state.history.length <= policy.maxHistory);
  for (const h of state.history) {
    requireValid(exact(h,"run id at result evidence") && numeric(h.run) &&
      (h.id === null || grants.has(h.id)) && resultCodes.includes(h.result) && evidence(h.evidence) &&
      Number.isSafeInteger(h.at) && h.at > 0);
  }
  for (const t of backlog) {
    const item = state.tasks[t.id];
    requireValid(exact(item,"status attempts evidence") && evidence(item.evidence) &&
      Number.isInteger(item.attempts) && item.attempts >= 0 && item.attempts <= policy.maxAttemptsPerSnapshot);
    if (!grants.has(t.id)) {
      requireValid(t.approval && t.status === "blocked" && item.status === "blocked" && !item.attempts);
    } else {
      requireValid(t.approval === null && t.status === "ready" && grants.get(t.id) === t.type &&
        policy.allowed[t.id] === t.type && ["ready","running","failed","completed"].includes(item.status));
      requireValid((item.status === "ready") === (item.attempts === 0));
    }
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
  state.history = state.history.slice(-policy.maxHistory);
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
    const item = state.tasks[task.id];
    if (task.depends.some(id => state.tasks[id].status !== "completed" || state.tasks[id].evidence !== key)) continue;
    if (data && item.evidence === key && item.status === "completed") continue;
    if (data && item.evidence === key && item.attempts >= policy.maxAttemptsPerSnapshot) {
      record(state,null,"circuit-open",now,key);
      return;
    }
    if (data) {
      if (item.evidence !== key) {
        Object.assign(item,fresh("ready"),{evidence:key});
        for (const child of queue.filter(t => t.depends.includes(task.id))) {
          state.tasks[child.id] = fresh("ready");
        }
      }
      item.status = "running";
      item.attempts++;
    }
    record(state,task.id,"running",now,key);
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
      requireValid(data && key === data.key && now - entry.at <= policy.deadlineSeconds * 1000);
      delivery = analyze(grants.get(id),data);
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
      "No eligible work remains on this snapshot. Await a new verified audit."),
    "Checks include policy, state and evidence validation. " +
      (data ? "Aggregate checks passed." : "Evidence unavailable or invalid."),
    "Model calls and model spend remain zero. Paid budget $0.",
    "## Current snapshot",
    ...[...grants.keys()].map(task => {
      const item = state.tasks[task];
      return "- " + task + " — " + item.status + ", attempts " + item.attempts + ", evidence " + item.evidence;
    }),
    "Unverified evidence attempts since the last verified snapshot — " + state.missingAttempts + ".",
    "## Blockers and approvals",
    ...backlog.filter(t => t.approval).sort((a,b) => a.priority-b.priority).map(t => "- " + t.id + " — " + t.approval),
  ].join("\n\n") + "\n";
  return {summary,failed};
}

export function readEvidence(input,now) {
  try { return validate(input,now); } catch { return null; }
}

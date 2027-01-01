// Only directory-level totals leave the private qualification workspace.
export function summarizeLeads(rows, asOf) {
  const states = {};
  let blocked = 0, passed = 0;
  for (const {state, history} of rows) {
    if (!/^[A-Z]{2}$/.test(state)) throw Error("invalid_lead_state");
    const item = states[state] ??= {leads:0, unassessed:0};
    item.leads++;
    const latest = history.at(-1);
    if (!latest) item.unassessed++;
    else if (latest.passed) passed++;
    else blocked++;
  }
  return {as_of:new Date(asOf).toISOString(), total:rows.length, passed, blocked, states};
}

export function prioritize(seed, coverage) {
  if (coverage?.verification?.status !== "verified" || coverage.realistic_matching?.diagnostics?.counts?.X !== 0)
    return [];
  const inventory = coverage.nationwide_coverage?.state_inventory;
  if (!Array.isArray(inventory) || inventory.length !== 50 || new Set(inventory.map(s=>s.state)).size !== 50)
    return [];
  return inventory.filter(s=>seed.states[s.state]?.leads).map(s=>({
    state:s.state, empty:s.public_dogs === 0,
    unsuitable:s.scenarios_without_suitable_matches, no_strong:s.scenarios_without_strong_matches,
    ...seed.states[s.state],
  })).sort((a,b)=>Number(b.empty)-Number(a.empty) || b.unsuitable-a.unsuitable ||
    b.no_strong-a.no_strong || b.unassessed-a.unassessed || a.state.localeCompare(b.state));
}

export function expansionLines(seed, priorities) {
  const top = priorities.filter(p=>p.unassessed).slice(0,5);
  return ["## Expansion","",
    "Historical screening through "+seed.as_of.slice(0,10)+" UTC found "+seed.total+" leads. "+
    seed.passed+" passed a dry run, "+seed.blocked+" were blocked and "+(seed.total-seed.passed-seed.blocked)+" await checks.",
    top.length ? "Current coverage puts these directory states first for unassessed leads — "+
      top.map(p=>p.state+" ("+p.unassessed+")").join(", ")+"." : "Priorities unavailable or no unassessed leads.",
    "Directory locations need dog-level confirmation. This ranking uses no provider requests and grants no publication rights.",""];
}

export function privateProgress(sync) {
  if (!sync?.sources) return null;
  const rows=sync.sources.filter(s=>s.enabled && s.publication_eligible===false);
  if (rows.some(s=>!Number.isSafeInteger(s.fetched_count)||s.fetched_count<0)) return null;
  return {private_sources:rows.length, successful:rows.filter(s=>s.status==="success").length,
    deferred:rows.filter(s=>s.status==="deferred").length, fetched:rows.reduce((n,s)=>n+s.fetched_count,0)};
}

export function progressLines(progress) {
  if (!progress) return [];
  return ["Private sources in the daily refresh — "+progress.private_sources+" enabled, "+
    progress.successful+" successful, "+progress.deferred+" deferred, "+progress.fetched+
    " rows fetched. Independent observation pairs require separate scheduler evidence.",""];
}
// Scope these figures to the sampled successful or failed runs. Wall time is not billing data.
export function schedulerUsage(data, repoId, now) {
  if (!Array.isArray(data?.workflow_runs)) return null;
  const runs = data.workflow_runs.filter(r=>r.repository?.id===repoId && r.head_repository?.id===repoId &&
    r.head_branch==="main" && r.event==="schedule" && r.status==="completed" &&
    r.path===".github/workflows/private-rescuegroups-observations.yml" &&
    Date.parse(r.run_started_at)>=now-7*86400000 && Date.parse(r.updated_at)<=now &&
    Date.parse(r.updated_at)>=Date.parse(r.run_started_at));
  return {sample:runs.length,success:runs.filter(r=>r.conclusion==="success").length,
    seconds:Math.round(runs.reduce((n,r)=>n+Date.parse(r.updated_at)-Date.parse(r.run_started_at),0)/1000)};
}

export function usageLines(usage) {
  if (!usage || ![usage.sample,usage.success,usage.seconds].every(n=>Number.isSafeInteger(n)&&n>=0) ||
      usage.sample>100 || usage.success>usage.sample) return ["Private scheduler runtime unavailable.",""];
  if (!usage.sample) return ["No completed scheduled observations workflow found in the seven-day sample.",""];
  return ["Private scheduler over seven days — "+usage.success+" of "+usage.sample+
    " sampled runs succeeded, with "+usage.seconds+" seconds of total elapsed time. Idle checks count. "+
    "Billing and completed observation pairs require separate evidence.",""];
}

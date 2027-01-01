import { incidentTimeline } from "./incidentTimeline.mjs";
import { sourceIssueId } from "./operationsCoordinator.mjs";
import { createHash } from "node:crypto";
import { PUBLICATION_CHECK_MAX_AGE_MS } from "../src/lib/dogVisibility.js";
import { SOURCE_SYNC_MAX_AGE_MS } from "../src/lib/productionMonitoring.js";

const prefix = "RescueGroups source: ";
const required = [
  "RescueGroups sync freshness", "Production homepage", "Essential quiz", "Quiz-to-results journey",
  "Matched dog profile", "Official adoption destination", "Critical JavaScript exceptions",
  "Matched listing freshness", "Representative dog profiles", "Read-only monitoring",
];
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
const fresh = (stamp, now, limit) => typeof stamp === "string" && now >= Date.parse(stamp) && now - Date.parse(stamp) <= limit;
const evidenceLimit = 15 * 60_000;
const week = 7 * 24 * 3600_000;
const validKey = value => typeof value === "string" && /^[a-f0-9]{24}$/.test(value);
const validName = value => typeof value === "string" && value.trim().length && value.length <= 160;
const check = (ok, reason) => { if (!ok) throw new Error(reason); };

function validateSnapshot(snapshot, now) {
  check(fresh(snapshot?.checked_at, now, evidenceLimit) && Number.isSafeInteger(snapshot.rows) && snapshot.rows > 0 &&
    Array.isArray(snapshot.sources) && snapshot.sources.length > 0, "public_evidence_unverified");
  check(snapshot.stale === 0, "stale_public_listings");
  check(snapshot.sitemap?.length === 2 && snapshot.sitemap.every(map =>
    map.count === snapshot.rows && map.extra === 0 && map.missing === 0), "sitemap_mismatch");
}

function verifiedSources({ monitoring, sync, snapshot, now, runId, attempt }) {
  check(/^\d+$/.test(runId) && Number.isSafeInteger(attempt) && attempt > 0 && monitoring?.run_id === runId && monitoring.run_attempt === attempt &&
    Array.isArray(monitoring.checks), "monitor_unverified");
  return verifyInventoryChecks({ monitoring, sync, snapshot, now });
}

// Local read-only readiness has no Actions run ID. The incident coordinator
// still requires its original workflow identity check above.
export function verifyInventoryChecks({ monitoring, sync, snapshot, now }, privatePair = null) {
  check(monitoring?.baseUrl === "https://hoomanfinder.com" && fresh(monitoring.checkedAt, now, evidenceLimit) &&
    Array.isArray(monitoring.checks), "monitor_unverified");
  const checks = new Map(monitoring.checks.map(c => [c.name, c.status]));
  check(checks.size === monitoring.checks.length && required.every(name => checks.get(name) === "pass") &&
    monitoring.checks.every(c => c.name.startsWith(prefix) || c.status === "pass"), "critical_or_missing_check");
  check(sync?.schema_version === 1 && /^\d+$/.test(sync.run_id) && Number.isSafeInteger(sync.run_attempt) && sync.run_attempt > 0 && fresh(sync.generated_at, now, SOURCE_SYNC_MAX_AGE_MS) &&
    monitoring.sync_run === sync.run_id && monitoring.sync_attempt === sync.run_attempt &&
    Array.isArray(sync.sources) && sync.sources.length, "sync_unverified");
  validateSnapshot(snapshot, now);
  const registry = new Map(snapshot.sources.map(s => [s.display_name, s]));
  check(registry.size === snapshot.sources.length && registry.size === sync.sources.length, "registry_mismatch");
  const enabled = [];
  const issueIds = new Set();
  for (const row of sync.sources) {
    const source = registry.get(row.source);
    check(validName(row.source) && source && registry.delete(row.source) && source.enabled === row.enabled, "source_identity");
    if (!row.enabled) {
      check(row.status === "disabled", "unexpected_disabled_source");
      continue;
    }
    const issueId = sourceIssueId(row);
    check(!issueIds.has(issueId), "ambiguous_source_name");
    issueIds.add(issueId);
    const last = Date.parse(row.last_successful_sync_at);
    if (row.status==="deferred") {
      const due=Date.parse(row.deferred_until);
      const current=Date.parse(source.last_successful_sync_at);
      const paired=privatePair?.source===source.id && privatePair.first===last && privatePair.latest===current &&
        privatePair.latest>=due && privatePair.latest<=now;
      check(row.error_category==="private_observation_interval_pending" && row.publication_eligible===false &&
        source.publication_eligible===false && source.exposed===0 && source.last_sync_status==="success" &&
        [row.fetched_count,row.inserted_count,row.updated_count,row.failed_count].every(n=>n===0) &&
        fresh(row.last_successful_sync_at,now,SOURCE_SYNC_MAX_AGE_MS) && last<=Date.parse(sync.generated_at) &&
        due===last+12*3600000 && due>Date.parse(sync.generated_at) &&
        Date.parse(monitoring.checkedAt)>=last && checks.get(prefix+row.source)==="pass" &&
        ((last===current && now<due) || paired), "private_interval_unverified");
      enabled.push({identity:digest([source.id,source.external_org_id,row.source]),
        name:row.source,failed:false,deferred:true,last});
      continue;
    }
    check(fresh(row.last_successful_sync_at, now, Infinity) && last <= Date.parse(sync.generated_at) &&
      Math.abs(Date.parse(source.last_successful_sync_at) - last) <= 60000 &&
      source.last_sync_status === row.status && Number.isSafeInteger(source.exposed) && source.exposed >= 0 &&
      [row.fetched_count,row.failed_count,row.inserted_count,row.updated_count].every(n => Number.isSafeInteger(n) && n >= 0),
    "registry_or_sync_conflict");
    const status = checks.get(prefix + row.source);
    const age = Date.parse(monitoring.checkedAt) - last;
    const expected = age > SOURCE_SYNC_MAX_AGE_MS ? "fail" : row.status === "success" ? "pass" : "partial";
    check(status === expected && age >= 0, "source_check_conflict");
    if (row.status === "success") {
      check(!row.error_category && row.failed_count === 0 && now - last <= SOURCE_SYNC_MAX_AGE_MS &&
        Date.parse(sync.generated_at) - last <= 3600_000, "success_unverified");
    }
    // Keep tracking other failure categories for eventual recovery, but never silence them.
    const safe = row.status === "partial" && row.error_category === "unverified_empty_roster" &&
      row.fetched_count === 0 && row.updated_count === 0 && row.inserted_count === 0 && row.failed_count === 0 &&
      source.exposed === 0;
    const identity = digest([source.id, source.external_org_id, row.source]);
    const fingerprint = digest([identity, row.status, row.error_category, last, status,
      source.publication_eligible, safe, now - last > PUBLICATION_CHECK_MAX_AGE_MS]);
    enabled.push({ safe, identity, fingerprint, name: row.source, last, failed: row.status !== "success" });
  }
  check(enabled.length > 0 && monitoring.checks.filter(c => c.name.startsWith(prefix)).length === enabled.length,
    "incomplete_reconciliation");
  return enabled;
}

function priorEpisodes(state, now) {
  check(state?.schema_version === 1 && /^\d+$/.test(state.last_run_id) &&
    fresh(state.generated_at, now, SOURCE_SYNC_MAX_AGE_MS), "prior_state_unverified");
  // Legacy coordinator history cannot confer an acknowledgement.
  const previous = state.notification_history;
  if (!previous) {
    check(!Object.hasOwn(state, "notification_history") && Array.isArray(state.active_issues), "invalid_history");
    return { open: [], weekly: [] };
  }
  check(previous.version === 1 && Array.isArray(previous.open) && previous.open.length <= 100 &&
    new Set(previous.open.map(x => x.identity)).size === previous.open.length &&
    previous.open.every(x => validName(x.name) && validKey(x.identity) && validKey(x.fingerprint) &&
      validKey(x.ack) && fresh(x.started, now, Infinity) && x.ack === digest([x.fingerprint, x.started])) &&
    Array.isArray(previous.weekly) && previous.weekly.length <= 700 && previous.weekly.every(x =>
      validName(x.name) && fresh(x.at, now, Infinity) && ["contained","recovered"].includes(x.event)), "invalid_history");
  return previous;
}

export function classifyIncidents(input) {
  const { now, previousState, acknowledgements = "" } = input;
  const at = new Date(now).toISOString();
  const reasons = [];
  let prior = { open: [], weekly: [] };
  try {
    check(previousState?.last_run_id !== input.runId, "reused_state");
    prior = priorEpisodes(previousState, now);
  } catch { reasons.push("prior_state_unverified"); }
  const weekly = prior.weekly.filter(x => fresh(x.at, now, week));
  let sources;
  try {
    sources = verifiedSources(input);
    check(prior.open.every(x => sources.some(s => s.identity === x.identity)), "missing_affected_source");
  } catch (error) {
    // Do not carry an acknowledgement through a gap in proof or infer recovery from absence.
    const reason = /^[a-z_]+$/.test(error.message) ? error.message : "invalid_evidence";
    const open = prior.open.map(x => {
      const fingerprint = digest([x.fingerprint, at]);
      return { ...x, acknowledged: false, fingerprint, ack: digest([fingerprint, x.started]) };
    });
    return { classification: "critical", alert: true, reasons: [...reasons, reason], recoveries: [],
      history: { version: 1, open, weekly } };
  }
  const unsafe = sources.some(s => s.failed && !s.safe) || sources.every(s => s.failed || s.deferred);
  if (unsafe) reasons.push("uncontained_source_failure");
  const ids = acknowledgements.split(",").map(id => id.trim());
  const accepted = new Set(ids.every(validKey) ? ids : []);
  const open = [], recoveries = [];
  for (const item of sources) {
    const before = prior.open.find(x => x.identity === item.identity);
    if (!item.failed) {
      if (before) {
        if (item.deferred || item.last <= Date.parse(before.started)) {
          reasons.push("recovery_unverified");
          open.push(before);
        } else {
          recoveries.push(item.name);
          weekly.push({ name: item.name, at, event: "recovered" });
        }
      }
      continue;
    }
    const same = before?.fingerprint === item.fingerprint;
    const started = same ? before.started : at;
    const ack = digest([item.fingerprint, started]);
    const acknowledged = !unsafe && same && accepted.has(ack);
    open.push({ identity: item.identity, name: item.name, fingerprint: item.fingerprint, started, ack, acknowledged });
    if (!acknowledged) reasons.push(!before ? "new_source" : same ? "awaiting_acknowledgement" : "changed_source");
    if (acknowledged) weekly.push({ name: item.name, at, event: "contained" });
  }
  const critical = unsafe || reasons.includes("prior_state_unverified") || reasons.includes("recovery_unverified");
  return { classification: critical ? "critical" : open.length ? "contained" : "healthy",
    alert: reasons.length > 0, reasons, recoveries, history: { version: 1, open, weekly: weekly.slice(-700) } };
}

export function applyIncidentPolicy(report, input) {
  const { history, ...decision } = classifyIncidents(input);
  const { sources, ...summary } = input.snapshot || {};
  if (sources) {
    summary.affected_sources = sources.filter(row => row.enabled && row.last_sync_status !== "success")
      .map(row => ({ name: row.display_name, public_listings: row.exposed }));
  }
  report.incidents = { ...decision, public_check: sources ? summary : null };
  report.state.notification_history = history;
  report.state.incident_timeline = incidentTimeline({...input,decision,history});
  if (decision.classification === "contained") {
    for (const entry of history.open) {
      const issue = report.active_issues.find(i => i.id === sourceIssueId({ source: entry.name }));
      if (!issue) continue;
      issue.priority = entry.acknowledged ? "routine" : "high";
      issue.escalation_required = report.state.incident_timeline.open.some(e =>
        e.key === "source-"+entry.identity && e.escalation);
      issue.category = "contained_source_degradation";
      issue.recommended_action = entry.acknowledged ? "Continue daily verification and weekly review." :
        "Review the quarantined roster and acknowledge this occurrence only after verification.";
    }
  }
}


// Never forward names, URLs, diagnostic text, or variable values to the Issues job.
export function weeklyTotals(daily, now) {
  check(daily?.mode === "daily" && daily.run_id === daily.state?.last_run_id &&
    daily.generated_at === daily.state?.generated_at && daily.incidents && daily.state.notification_history &&
    fresh(daily.generated_at, now, SOURCE_SYNC_MAX_AGE_MS), "weekly_evidence_unverified");
  const { weekly } = priorEpisodes(daily.state, now);
  return ["contained", "recovered"].map(event => new Set(weekly
    .filter(x => x.event === event && fresh(x.at, now, week)).map(x => x.name)).size).join(",");
}

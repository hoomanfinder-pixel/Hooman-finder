import { createHash } from "node:crypto";
// Reporting does not grant acknowledgements, change publication or retry providers.
const day = 86400000;
const iso = time => new Date(time).toISOString();
const count = n => Number.isSafeInteger(n) && n >= 0;
const kinds = new Set(["external source","adoption journey","inventory freshness","sitemap",
  "security or privacy","authorization","resource limit","evidence unavailable"]);
const validStamp = (stamp, now) => Number.isFinite(Date.parse(stamp)) && Date.parse(stamp) <= now;

export function incidentTimeline({decision, history, snapshot, monitoring, sync, previousState, now,
  readError, retries = [], runId}) {
  const current = new Map();
  const add = (kind, key=kind, details={}) => current.set(key, {key,kind,...details});
  const previous = previousState?.incident_timeline;
  const usable = previousState?.last_run_id !== runId && previous?.version === 1 &&
    Array.isArray(previous.open) && previous.open.length <= 120 &&
    previous.open.every(e => kinds.has(e?.kind) && typeof e.key === "string" &&
      (e.key === e.kind || /^source-[a-f0-9]{24}$/.test(e.key)) &&
      validStamp(e.first,now) && validStamp(e.latest,now) && count(e.observations) && count(e.attempts));
  const prior = new Map(usable ? previous.open.map(e=>[e.key,e]) : []);
  const unverified = decision.reasons.some(r=>["prior_state_unverified","missing_affected_source",
    "monitor_unverified","sync_unverified","source_identity","registry_mismatch","registry_or_sync_conflict"].includes(r));
  if (unverified || (previous && !usable)) add("evidence unavailable");
  if (/^untrusted_public_source$|^blocked_public_listing$|^anonymous_key_required$/.test(readError)) add("security or privacy");
  if (/^public_http_40[13]$/.test(readError)) add("authorization");
  if (readError === "public_http_429" || readError === "page_limit") add("resource limit");
  if (readError?.startsWith("invalid_sitemap") || snapshot?.sitemap?.some(s=>s.extra || s.missing || s.count!==snapshot.rows)) add("sitemap");
  if (snapshot?.stale) add("inventory freshness");
  for (const c of monitoring?.checks || []) {
    if (c.status==="pass" || c.name.startsWith("RescueGroups source: ")) continue;
    if (c.name==="Read-only monitoring") add("security or privacy");
    else if (/freshness/i.test(c.name)) add("inventory freshness");
    else add("adoption journey");
  }
  for (const s of sync?.sources || []) {
    if (/^upstream_http_40[13]$|authorization|eligibility/.test(s.error_category)) add("authorization");
    if (/^upstream_http_429$|budget|rate_limit/.test(s.error_category)) add("resource limit");
  }
  for (const entry of history.open) {
    const source = snapshot?.sources?.find(s=>s.display_name===entry.name);
    const key = "source-"+entry.identity;
    const contained = decision.classification==="contained";
    add("external source",key,{fingerprint:entry.fingerprint, affected:source?.exposed ?? null,
      contained, acknowledged:entry.acknowledged, since:entry.started});
  }
  if (decision.classification==="critical") {
    for(const row of sync?.sources || []){
      if(!row.enabled || !["partial","failed","unverified"].includes(row.status)) continue;
      const source=snapshot?.sources?.find(s=>s.display_name===row.source);
      if (!source) continue;
      const hash = value=>createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0,24);
      const key="source-"+hash([source.id,source.external_org_id,row.source]);
      add("external source",key,{fingerprint:hash([row.status,row.error_category]),affected:source.exposed,contained:false});
    }
  }
  if (decision.classification==="critical" && !current.size) add("evidence unavailable");
  const open = [];
  const verified = decision.classification!=="critical";
  for (const item of current.values()) {
    const old = prior.get(item.key);
    const same = old && item.fingerprint===old.fingerprint && old.contained===item.contained &&
      old.affected===item.affected && !old.pending;
    const first = old?.first || item.since || iso(now);
    const observations = (old?.observations || 0)+1;
    const reminder = !validStamp(old?.notified,now) || now-Date.parse(old.notified)>=7*day;
    const escalation = !item.contained || (!item.acknowledged && now-Date.parse(first)>=7*day);
    const notify = !item.acknowledged && (!same || reminder || (escalation && !old?.escalation));
    open.push({...item,first,latest:iso(now),observations,attempts:(old?.attempts||0) +
      (item.kind==="evidence unavailable" ? retries.length : 0),
      change:!old?"new":same?"unchanged":"changed",escalation,notify,
      notified: notify ? iso(now) : old?.notified || null});
  }
  const closed=[];
  for(const old of prior.values()) {
    if(current.has(old.key)) continue;
    if (!verified) open.push({...old,pending:true,notify:false,escalation:true});
    else closed.push({key:old.key,kind:old.kind,first:old.first,latest:old.latest,
      observations:old.observations,attempts:old.attempts,cleared:iso(now)});
  }
  const log = usable && Array.isArray(previous.log) ? previous.log.filter(r=>validStamp(r?.at,now) &&
    /^\d+$/.test(r.run) && count(r.open) && count(r.retries) && count(r.closed) && count(r.changes))
    .map(({at,run,open,retries,closed,changes})=>({at,run,open,retries,closed,changes})) : [];
  const changes=open.filter(e=>e.notify).length;
  log.push({at:iso(now),run:runId,open:open.length,retries:retries.length,closed:closed.length,changes});
  return {version:1,open,closed,log:log.slice(-90),retries,
    annotate:decision.alert && (decision.classification==="critical" || changes>0 || !usable)};
}

// Limit automatic recovery to one extra anonymous GET across the whole snapshot.
// Never retry a provider, a denied request, throttling or an invalid result.
export function recoveringRead(request, attempts, pause = ms=>new Promise(resolve=>setTimeout(resolve,ms))) {
  return async (url,options) => {
    const response = await request(url,options);
    if (options.method!=="GET" || options.redirect!=="error" || attempts.length ||
        ![502,503,504].includes(response.status) || response.headers.get("retry-after")!==null) return response;
    const attempt = {status:response.status, recovered:false};
    attempts.push(attempt);
    await response.body?.cancel();
    await pause(500);
    options.signal?.throwIfAborted();
    const second = await request(url,options);
    attempt.recovered = second.ok;
    return second;
  };
}

export function founderPulse(report) {
  const snapshot=report.incidents?.public_check, timeline=report.state?.incident_timeline;
  if (!timeline || (report.mode==="weekly" && report.daily_report_status!=="current")) return [];
  const inventory=report.systems.inventory;
  const active=timeline.open.filter(e=>!e.pending);
  const changed=active.filter(e=>e.change!=="unchanged");
  const repeated=active.length-changed.length;
  const delta=snapshot?.movement;
  const categories=[...new Set(changed.map(e=>e.kind).filter(k=>kinds.has(k)))];
  return ["## Founder summary","",
    snapshot ? "Measured "+snapshot.checked_at+" · "+snapshot.rows+" public dogs · "+
      (snapshot.shelters ?? "unknown")+" shelters represented · "+(snapshot.states ?? "unknown")+" states." : "Current public inventory could not be verified.",
    delta ? "Since the pre-sync sitemap, "+delta.added+" public listings appeared and "+delta.removed+" left." :
      "Public additions and removals unavailable. Database inserts are tracked separately.",
    "Sync succeeded for "+(inventory.successful_sources ?? "unknown")+" sources. "+
      (inventory.failed_sources ?? "Unknown")+" failed or need review.",
    "New or changed incidents "+changed.length+(categories.length?" ("+categories.join(", ")+")":"")+
      " · unchanged "+repeated+" · pending verification "+(timeline.open.length-active.length)+
      " · contained "+active.filter(e=>e.contained).length+".",
    "Automatic read retries "+timeline.retries.length+" · successful responses "+timeline.retries.filter(r=>r.recovered).length+".",
    ...(active.some(e=>e.contained&&!e.acknowledged)?["Decision pending. Review the quarantined sources before acknowledging them."]:[]),
    ...(active.some(e=>e.escalation)?["Escalation required. Review the current failure evidence below."]:[]),
    ""];
}

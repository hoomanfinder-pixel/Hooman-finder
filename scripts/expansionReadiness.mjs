// An additional promotion gate. Never change source health, monitoring results,
// workflow notifications or publication flags here.
import {checkObservations} from "./pilot-observations.cjs";
import {authorizationFingerprint} from "./privateObservationScheduler.mjs";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { readPublic } from "./publicContainment.mjs";
import { verifyInventoryChecks } from "./productionIncidents.mjs";
import { isPubliclyVisibleDog } from "../src/lib/dogVisibility.js";
import { evaluateIngestionHealth, PUBLIC_LISTING_MAX_AGE_MS } from "../src/lib/productionMonitoring.js";
import { trustedFetch } from "./inventoryFetch.mjs";

const hash = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const requireCheck = (condition, code) => { if (!condition) throw Error(code); };
const counters = ["failed_count","inserted_count","updated_count","stale_marked_count","filtered_count"];
const zero = row => counters.every(k => row[k] === 0);

// Exact historical records reviewed December 29. A new source, attempt,
// changed last-success timestamp or publication flag cannot inherit these.
const reviewed = {
  partial: new Map([
    ["28336a3f957db647e024ded0e3fd498954893bd78d94a7db9ef604806092be97", 37],
    ["7287bda4d6edc276cb95c7cde6240dbb50193b95c23c84a8fb4daf01514ddba1", 14]
  ]),
  stuck: new Set([
    "379964dfbf3988f757843f7fabb29a7f2bc96c28e535e0e1a61aff9075101563",
    "65e4178f6b44ccc78df2aab8ee35001bba082a19a580e13dce521da73d8382a8",
    "94e18ea4cb4f2c2c46ecc713bcd445d2ee8a681af45026a2bc7393c973108264",
    "ea924b8c443d292681d1aae8a1b79738aca360b87ac51a871ad432aa93f4eb87"
  ])
};

function independentPair(context, snapshot, completed, now) {
  if (!context) return null;
  const {window:w,selection,policy,registry}=context;
  const org=selection?.selected?.[0];
  const source=snapshot.sources.find(s=>s.id===w?.source_id);
  requireCheck(w?.status==="observations_complete" && source?.enabled && source.publication_eligible===false &&
    source.exposed===0 && source.last_sync_status==="success" && registry?.id===source.id &&
    registry.shelter_id===w.shelter_id && registry.last_sync_status==="success" &&
    registry.enabled===true && registry.publication_eligible===false &&
    Date.parse(registry.last_successful_sync_at)===Date.parse(source.last_successful_sync_at) &&
    selection.selected.length===1 &&
    w.external_org_id===String(org.org_id) && w.external_org_id===source.external_org_id &&
    w.selected_dog_count===org.dog_count && w.selection_fingerprint===hash(selection) &&
    w.authorization_fingerprint===authorizationFingerprint(policy,w.external_org_id,org.state,now) &&
    Date.parse(w.selection_generated_at)===Date.parse(selection.generated_at) && now<Date.parse(w.expires_at) &&
    Date.parse(w.expires_at)<=Date.parse(selection.generated_at)+86400000 &&
    Number.isInteger(w.attempts) && w.attempts>=2 && w.attempts<=4, "private_window_mismatch");
  const rows=completed.filter(r=>r.ingestion_source_id===source.id).slice(0,2);
  requireCheck(rows.length===2 && rows.every(r=>/^[a-f0-9]{64}$/.test(r.roster_fingerprint)), "missing_roster_evidence");
  // The manager independently compares both rows to the signed proof and current registry before enabling.
  checkObservations(rows,registry,selection,720,now);
  return {source:source.id,first:Date.parse(rows[1].finished_at),latest:Date.parse(rows[0].finished_at)};
}

export function assessReadiness({ monitoring, sync, snapshot, staleCandidates, running, completed, now, observation }, pins = reviewed) {
  const pair=independentPair(observation,snapshot,completed,now);
  const enabled = verifyInventoryChecks({ monitoring, sync, snapshot, now },pair);
  requireCheck(sync.repository === "hoomanfinder-pixel/Hooman-finder" &&
    Array.isArray(monitoring.externalLinks) && monitoring.externalLinks.length > 0 && monitoring.externalLinks.every(r => r.status === "reachable"),
  "destination_or_repository_unverified");
  const sources = snapshot.sources.filter(s => s.enabled);
  const byId = new Map(sources.map(s => [s.id, s]));
  const exceptions = new Map();
  for (const issue of enabled.filter(item => item.failed)) {
    const source = sources.find(s => s.display_name === issue.name);
    const cap = pins.partial.get(hash([source.id,source.external_org_id,source.last_successful_sync_at,source.publication_eligible]));
    requireCheck(issue.safe && cap && source.exposed === 0, "uncontained_source");
    exceptions.set(source.id, { cap, stale: 0 });
  }
  // Every enabled source must have a completed attempt matching both the
  // registry and the recent reconciliation. New partial or active runs stop us.
  const latest = new Map();
  for (const run of completed) {
    if (!latest.has(run.ingestion_source_id)) latest.set(run.ingestion_source_id, run);
  }
  for (const source of sources) {
    const r = latest.get(source.id);
    const stamp = Date.parse(r?.finished_at);
    const summary = sync.sources.find(s => s.source === source.display_name);
    if (source.id===pair?.source && summary.status==="deferred") {
      requireCheck(stamp===pair.latest && Date.parse(summary.last_successful_sync_at)===pair.first,
        "observation_not_anchored_to_sync");
      continue;
    }
    requireCheck(r && r.status === source.last_sync_status && Date.parse(r.started_at) < stamp &&
      stamp <= now && Math.abs(stamp - Date.parse(sync.generated_at)) <= 3600000 &&
      r.fetched_count === summary.fetched_count && r.failed_count === 0 &&
      r.inserted_count === summary.inserted_count && r.updated_count === summary.updated_count &&
      (exceptions.has(source.id) ? zero(r) && r.fetched_count === 0 :
        stamp === Date.parse(source.last_successful_sync_at)), "latest_run_conflict");
  }
  for (const r of running) {
    const newer = latest.get(r.ingestion_source_id);
    requireCheck(byId.has(r.ingestion_source_id) && pins.stuck.has(hash([r.id,r.ingestion_source_id,r.started_at])) &&
      r.status === "running" && r.finished_at === null && r.fetched_count === 0 && zero(r) &&
      Date.parse(r.started_at) < Date.parse(newer?.started_at), "unknown_or_active_run");
  }
  for (const d of staleCandidates) {
    if (!isPubliclyVisibleDog({ ...d, last_checked_at: new Date(now).toISOString() }, { now })) continue;
    const source = byId.get(d.ingestion_source_id);
    const exception = exceptions.get(d.ingestion_source_id);
    requireCheck(exception && source.external_org_id === String(d.rescuegroups_org_id) &&
      Date.parse(d.last_checked_at) <= Date.parse(source.last_successful_sync_at) &&
      ++exception.stale <= exception.cap, "uncontained_stale_listing");
  }
  const checks = evaluateIngestionHealth({ sources, staleCandidates, overdueRuns: running }, { now });
  return { checked_at: new Date(now).toISOString(), inventory_ready: true, public_dogs: snapshot.rows,
    public_dogs_by_state: snapshot.public_dogs_by_state,
    unresolved_public_placements: snapshot.unresolved_public_placements,
    contained_partial_sources: exceptions.size, contained_stale: [...exceptions.values()].reduce((n,x) => n+x.stale,0),
    superseded_runs: running.length, monitoring: checks };
}

export async function readiness(env, monitoring, sync, selection) {
  const snapshot = await readPublic(env);
  const db = createClient(env.VITE_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: trustedFetch(new URL("/rest/v1/", env.VITE_SUPABASE_URL), fetch, 6, "GET") }
  });
  const exact = async query => {
    const { data, error, count } = await query;
    requireCheck(!error && Array.isArray(data) && data.length === count, "incomplete_ingestion_read");
    return data;
  };
  const now = Date.now();
  const fields = "id,ingestion_source_id,status,started_at,finished_at,fetched_count,roster_fingerprint," + counters.join(",");
  const [staleCandidates, running, completed] = await Promise.all([
    exact(db.from("dogs").select(`
      id,source,rescuegroups_id,external_id,rescuegroups_org_id,ingestion_source_id,
      placement_state,photo_url,adoption_url,source_url,last_checked_at,adoptable,
      adoption_pending,urgency_level,availability_status,imported_status,description,placement_note,name,
      ingestion_sources(id,source_type,external_org_id,enabled,publication_eligible)
    `, { count: "exact" }).eq("source","rescuegroups").eq("adoptable", true)
      .or("last_checked_at.is.null,last_checked_at.lt." + new Date(now - PUBLIC_LISTING_MAX_AGE_MS).toISOString() +
        ",last_checked_at.gt." + new Date(now).toISOString())),
    exact(db.from("ingestion_runs").select(fields, { count:"exact" }).eq("status","running")),
    exact(db.from("ingestion_runs").select(fields, { count:"exact" })
      .gte("started_at", new Date(now - 37*3600000).toISOString()).neq("status","running")
      .order("started_at", { ascending: false }))
  ]);
  let observation;
  const org=selection?.selected?.[0];
  if (org && sync.sources.some(s=>s.source===org.name && s.status==="deferred")) {
    const windows=await exact(db.from("expansion_observation_windows")
      .select("source_id,shelter_id,external_org_id,selected_dog_count,selection_generated_at,selection_fingerprint,authorization_fingerprint,status,attempts,expires_at",{count:"exact"})
      .eq("external_org_id",String(org.org_id)).eq("selection_fingerprint",hash(selection)));
    requireCheck(windows.length===1,"observation_window_missing");
    const rows=await exact(db.from("ingestion_sources")
      .select("id,shelter_id,enabled,publication_eligible,last_sync_status,last_sync_attempt_at,last_successful_sync_at",{count:"exact"})
      .eq("id",windows[0].source_id).eq("external_org_id",String(org.org_id))
      .eq("disabled_reason","Controlled multistate pilot: observing rosters without dog writes"));
    requireCheck(rows.length===1,"observation_registry_missing");
    observation={window:windows[0],registry:rows[0],selection,policy:JSON.parse(env.RG_PILOT_PUBLIC_POLICY)};
  }
  return assessReadiness({ monitoring, sync, snapshot, staleCandidates, running, completed, observation, now: Date.now() });
}

export function readOperatorEvidence(env, monitorPath, syncPath, selection) {
  requireCheck(monitorPath && syncPath, "missing_monitor_or_sync_evidence");
  const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
  return readiness(env, read(monitorPath), read(syncPath), selection);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await readOperatorEvidence(process.env, ...process.argv.slice(2));
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } catch (error) {
    const reason = /^[a-z_]+$/.test(error.message) ? error.message : "evidence_read_failed";
    process.stderr.write(JSON.stringify({ inventory_ready: false, reason }) + "\n");
    process.exitCode = 1;
  }
}

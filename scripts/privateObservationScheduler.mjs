import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import dotenv from "dotenv";
import { createClient } from "@supabase/supabase-js";
import { checkObservations, MINIMUM_MINUTES } from "./pilot-observations.cjs";

const require = createRequire(import.meta.url);
const { pilotGrant } = require("./rescuegroups-pilot-policy.cjs");
const { authorizationLifecycleExpiresAt } = require("./dry-run-rescuegroups-pilot.cjs");

export const OBSERVATION_MARKER = "Controlled multistate pilot: observing rosters without dog writes";
export const OBSERVATION_DAY_MS = 24 * 60 * 60 * 1000;
export const OBSERVATION_SCHEDULE_INTERVAL_MS = 3 * 60 * 60 * 1000;
export const OBSERVATION_SYNC_SLACK_MS = 20 * 60 * 1000;
export const MAX_OBSERVATION_ATTEMPTS = 4;
export const MAX_ACTIVE_OBSERVATION_WINDOWS = 2;
export const MAX_OBSERVATION_PROVIDER_REQUESTS = MAX_ACTIVE_OBSERVATION_WINDOWS * MAX_OBSERVATION_ATTEMPTS * 5;

const sha256 = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fail = code => { throw Object.assign(Error(code), { code }); };

export function authorizationFingerprint(policy, orgId, state, now = Date.now()) {
  let grant;
  try { grant = pilotGrant(JSON.stringify(policy), String(orgId), state, now); }
  catch { fail("private_observation_authorization_invalid"); }
  const authorization = policy.authorization || {};
  return sha256({
    registration_id: authorization.RG_RESCUEGROUPS_AUTHORIZATION_ID,
    actions: String(authorization.RG_RESCUEGROUPS_AUTHORIZED_ACTIONS || "").split(",").map(x => x.trim()).sort(),
    org_ids: String(authorization.RG_RESCUEGROUPS_AUTHORIZED_ORG_IDS || "").split(",").map(x => x.trim()).sort(),
    org_id: String(orgId),
    placement: grant.placement,
    website: grant.website,
    adoption_origins: [...grant.adoptionOrigins].sort(),
    image_origins: [...grant.imageOrigins].sort(),
    display: grant.display,
    images: grant.images,
    probe: grant.probe,
  });
}

export function createObservationWindow(input) {
  return buildWindow(input,false);
}

// One-time handoff of an already private pilot. The old success imposes
// a lower bound on the first attempt, but never counts toward the new pair.
export function enrollObservationWindow({source,org,selection,qualification,policy,now=Date.now(),env}) {
  const {signReport}=require("./pilot-observations.cjs");
  const {evaluateExpansionThresholds}=require("./expansionThresholds.cjs");
  const {verifySourceChangeAuthorization}=require("./manage-rescuegroups-pilot.cjs");
  const owner=verifySourceChangeAuthorization(env,[String(org.org_id)],"enroll-private",now);
  const proof=qualification.private_enrollment;
  const grant=pilotGrant(JSON.stringify(policy),String(org.org_id),org.state,now);
  if (!proof || qualification.reconciliation || qualification.pilot_signature!==
      signReport(env.RESCUEGROUPS_API_KEY,selection,qualification,grant)) fail("private_enrollment_signature");
  const threshold=evaluateExpansionThresholds({fetched:proof.fetched,candidateable:proof.candidateable,
    verified:proof.verified,gains:proof.gains,stateUncovered:proof.state_uncovered,scenarioCount:proof.scenario_count});
  const previous=Date.parse(source.last_successful_sync_at);
  const selected=Date.parse(selection.generated_at);
  if (source.disabled_reason!==OBSERVATION_MARKER || source.last_sync_status!=="success" ||
      source.id!==proof.source || source.shelter_id!==proof.shelter ||
      source.last_successful_sync_at!==proof.previous_finish || !(previous<proof.started && proof.started<=selected) ||
      selection.selected?.[0]?.dog_count!==proof.fetched || proof.verified!==qualification.summary?.exact_expected_public_increase ||
      !threshold.eligible || threshold.pathway!==proof.pathway || proof.suitable!==proof.gains?.suitable)
    fail("private_enrollment_mismatch");
  const window=buildWindow({source,org,selection,qualification,policy,now},true);
  const expires=Math.min(Date.parse(window.expires_at),Date.parse(owner.expiresAt),
    proof.started+OBSERVATION_DAY_MS,Date.parse(selection.coverage_report_generated_at)+OBSERVATION_DAY_MS,
    Date.parse(selection.source_report_generated_at)+OBSERVATION_DAY_MS);
  const first=Math.max(now,previous+MINIMUM_MINUTES*60000);
  // Reserve both dispatch delays as well as the full finish-to-start interval.
  if (!(expires-first>MINIMUM_MINUTES*60000+2*OBSERVATION_SCHEDULE_INTERVAL_MS+OBSERVATION_SYNC_SLACK_MS))
    fail("private_enrollment_timing");
  return {...window,expires_at:new Date(expires).toISOString()};
}

function buildWindow({ source, org, selection, qualification, policy, now = Date.now() },enrolled) {
  const selected = selection?.selected;
  const selectedAt = Date.parse(selection?.generated_at || "");
  const qualificationAt = Date.parse(qualification?.generated_at || "");
  const count = selected?.[0]?.dog_count;
  if (!source?.id || !source.shelter_id || source.enabled !== enrolled || source.publication_eligible !== false ||
      String(source.external_org_id) !== String(org?.org_id) || selected?.length !== 1 ||
      String(selected[0].org_id) !== String(org.org_id) || !Number.isSafeInteger(count) || count < 1 || count > 250 ||
      !Number.isFinite(selectedAt) || selectedAt > now || !Number.isFinite(qualificationAt) || qualificationAt > now)
    fail("private_observation_window_evidence_invalid");
  const grant = pilotGrant(JSON.stringify(policy), String(org.org_id), org.state, now);
  const lifecycleExpires = authorizationLifecycleExpiresAt(policy.authorization || {});
  const eligibilityExpires = Date.parse(grant.eligibility.expires_at);
  if (!Number.isFinite(lifecycleExpires) || !Number.isFinite(eligibilityExpires))
    fail("private_observation_authorization_invalid");
  const expiresAt = Math.min(selectedAt + OBSERVATION_DAY_MS, qualificationAt + OBSERVATION_DAY_MS,
    lifecycleExpires, eligibilityExpires);
  // Leave enough room for a first run, its 12-hour interval, schedule jitter, and completion.
  if (expiresAt - now <= MINIMUM_MINUTES * 60_000 + OBSERVATION_SCHEDULE_INTERVAL_MS + OBSERVATION_SYNC_SLACK_MS)
    fail("private_observation_window_too_short");
  return {
    source_id: source.id,
    external_org_id: String(org.org_id),
    shelter_id: source.shelter_id,
    selection_fingerprint: sha256(selection),
    authorization_fingerprint: authorizationFingerprint(policy, org.org_id, org.state, now),
    selection_generated_at: new Date(selectedAt).toISOString(),
    selected_dog_count: count,
    expires_at: new Date(expiresAt).toISOString(),
    attempts: 0,
    status: "active",
    status_reason: null,
  };
}

function completeRun(run, expectedCount) {
  return run.status === "success" && Number.isSafeInteger(run.fetched_count) && run.fetched_count > 0 &&
    run.fetched_count <= 250 && run.filtered_count === run.fetched_count &&
    [run.inserted_count, run.updated_count, run.stale_marked_count, run.failed_count].every(value => value === 0) &&
    Math.abs(run.fetched_count - expectedCount) <= Math.min(5, Math.floor(expectedCount / 10));
}

export function planObservation({ window, source, runs = [], policy, now = Date.now() }) {
  const status = (kind, reason) => ({ action: kind, reason });
  if (window.status !== "active") return status("skip", "window_not_active");
  const expiresAt = Date.parse(window.expires_at), selectedAt = Date.parse(window.selection_generated_at);
  if (!Number.isFinite(expiresAt) || !Number.isFinite(selectedAt) || selectedAt > now || expiresAt > selectedAt + OBSERVATION_DAY_MS || expiresAt <= selectedAt)
    return status("revoke", "window_time_invalid");
  if (now >= expiresAt) return status("expire", "observation_window_expired");
  if (!source || source.id !== window.source_id || String(source.external_org_id) !== String(window.external_org_id) ||
      source.shelter_id !== window.shelter_id || source.enabled !== true || source.publication_eligible !== false ||
      source.disabled_reason !== OBSERVATION_MARKER)
    return status("revoke", "staged_source_identity_or_flags_changed");
  try {
    if (authorizationFingerprint(policy, window.external_org_id, source.state, now) !== window.authorization_fingerprint)
      return status("revoke", "authorization_scope_changed");
  } catch {
    return status("revoke", "authorization_revoked_or_expired");
  }
  if (!Number.isSafeInteger(window.attempts) || window.attempts < 0 || window.attempts > MAX_OBSERVATION_ATTEMPTS)
    return status("revoke", "observation_attempt_count_invalid");
  if (source.last_sync_status === "running" || runs.some(run => run.status === "running" && Date.parse(run.started_at) >= selectedAt))
    return status("defer", "observation_already_running");
  const ordered = [...runs].filter(run => Date.parse(run.started_at) >= selectedAt)
    .sort((a,b) => Date.parse(a.started_at) - Date.parse(b.started_at));
  const last = ordered.at(-1);
  if (ordered.some(run => [run.inserted_count, run.updated_count, run.stale_marked_count].some(n => n !== 0)))
    return status("expire", "nonzero_or_unknown_writes");
  if (last && !(Date.parse(last.started_at) < Date.parse(last.finished_at) && Date.parse(last.finished_at) <= now))
    return status("revoke", "invalid_run_time");
  if (last && Date.parse(last.started_at) === Date.parse(source.last_sync_attempt_at) &&
      last.status === "success" && Date.parse(last.finished_at) !== Date.parse(source.last_successful_sync_at))
    return status("revoke", "latest_observation_timestamp_mismatch");
  const tail = ordered.slice(-2);
  if (tail.length === 2 && tail.every(run => completeRun(run, window.selected_dog_count))) {
    const selection = { generated_at: window.selection_generated_at,
      selected: [{ org_id: window.external_org_id, dog_count: window.selected_dog_count }] };
    try {
      checkObservations(tail.reverse(), source, selection, MINIMUM_MINUTES, now);
      return status("complete", "two_complete_zero_write_observations_verified");
    } catch (error) {
      if (error.code !== "observation_interval_pending")
        return status("expire", "observation_pair_failed_" + error.code);
    }
  }
  if (last?.status === "success" && !completeRun(last, window.selected_dog_count))
    return status("expire", "complete_observation_evidence_mismatch");
  if (window.attempts >= MAX_OBSERVATION_ATTEMPTS) return status("expire", "observation_attempt_limit_reached");
  let dueAt = selectedAt;
  const previousFinish=Date.parse(source.last_successful_sync_at);
  if (previousFinish < selectedAt)
    dueAt=Math.max(dueAt,previousFinish+MINIMUM_MINUTES*60000);
  const successes = ordered.filter(run => completeRun(run, window.selected_dog_count));
  if (successes.length) dueAt = Date.parse(successes.at(-1).finished_at) + MINIMUM_MINUTES * 60_000;
  if (last && !completeRun(last, window.selected_dog_count)) {
    const failedRetry = Date.parse(last.finished_at) + OBSERVATION_SCHEDULE_INTERVAL_MS;
    dueAt = Math.max(dueAt, failedRetry);
  }
  if (now < dueAt) return { action: "defer", reason: "observation_interval_pending", due_at: new Date(dueAt).toISOString() };
  const remaining = expiresAt - now;
  const needed = (last && completeRun(last, window.selected_dog_count)
    ? 0 : MINIMUM_MINUTES * 60_000 + OBSERVATION_SCHEDULE_INTERVAL_MS) + OBSERVATION_SYNC_SLACK_MS;
  if (remaining <= needed) return status("expire", "insufficient_time_for_complete_observation_pair");
  return { action: "run", reason: "complete_zero_write_observation_due", org_id: window.external_org_id };
}

export function requestBudgetForWindows(count) {
  if (!Number.isSafeInteger(count) || count < 0 || count > MAX_ACTIVE_OBSERVATION_WINDOWS)
    fail("private_observation_window_limit_exceeded");
  return count * MAX_OBSERVATION_ATTEMPTS * 5;
}

export async function prepareScheduledObservations({ env = process.env, now = Date.now(), createDbClient = createClient } = {}) {
  if (!env.VITE_SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY ||
      !env.RG_PILOT_PUBLIC_POLICY) fail("private_observation_configuration_missing");
  let policy;
  try { policy = JSON.parse(env.RG_PILOT_PUBLIC_POLICY); } catch { fail("private_observation_policy_invalid"); }
  const client=createDbClient(env.VITE_SUPABASE_URL,env.SUPABASE_SERVICE_ROLE_KEY,
    {auth:{persistSession:false,autoRefreshToken:false}});
  const {data:windows,error:windowError}=await client.from("expansion_observation_windows")
    .select("id,source_id,external_org_id,shelter_id,selection_fingerprint,authorization_fingerprint,selection_generated_at,selected_dog_count,expires_at,attempts,status")
    .eq("status","active").order("expires_at",{ascending:true}).limit(MAX_ACTIVE_OBSERVATION_WINDOWS+1);
  if(windowError) fail("observation_window_read_failed");
  if((windows||[]).length>MAX_ACTIVE_OBSERVATION_WINDOWS) fail("observation_window_capacity_exceeded");
  const due=[], plan=[];
  for(const window of windows||[]) {
    const {data:sourceRows,error:sourceError}=await client.from("ingestion_sources")
      .select("id,external_org_id,shelter_id,enabled,publication_eligible,last_sync_status,last_sync_attempt_at,last_successful_sync_at,disabled_reason,shelters(state)")
      .eq("id",window.source_id);
    if(sourceError) fail("observation_source_read_failed");
    const source=sourceRows?.length===1?{...sourceRows[0],state:sourceRows[0].shelters?.state}:null;
    const {data:runs,error:runError}=await client.from("ingestion_runs")
      .select("started_at,finished_at,status,fetched_count,filtered_count,failed_count,inserted_count,updated_count,stale_marked_count,roster_fingerprint")
      .eq("ingestion_source_id",window.source_id).order("started_at",{ascending:false}).limit(4);
    if(runError) fail("observation_runs_read_failed");
    const action=planObservation({window,source,runs:runs||[],policy,now});
    if(["complete","expire","revoke"].includes(action.action)) {
      const status=action.action==="complete"?"observations_complete":action.action==="expire"?"expired":"revoked";
      const {data,error}=await client.from("expansion_observation_windows").update({status,status_reason:action.reason,
        updated_at:new Date(now).toISOString()}).eq("id",window.id).eq("attempts",window.attempts).eq("status","active").select("id").maybeSingle();
      if(error) fail("observation_window_transition_failed");
      if(data?.id!==window.id) fail("observation_window_transition_raced");
      continue;
    }
    if(action.action!=="run") continue;
    // Planning never consumes an attempt. The database claims the exact
    // window version and starts the run together just before provider I/O.
    plan.push({ id:window.id, attempts:window.attempts, org:String(window.external_org_id) });
    due.push(String(window.external_org_id));
  }
  if(due.length>MAX_ACTIVE_OBSERVATION_WINDOWS || due.some(id=>!/^\d{1,12}$/.test(id)))
    fail("private_observation_scope_invalid");
  if(due.length && due.length*5>MAX_ACTIVE_OBSERVATION_WINDOWS*5) fail("private_observation_request_budget_exceeded");
  return {orgIds:due,plan,windowsProcessed:(windows||[]).length,maximumProviderRequests:due.length*5};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const envFile=process.argv[2];
  if(process.argv.length>3) fail("invalid_arguments");
  if(envFile) Object.assign(process.env,dotenv.parse(fs.readFileSync(path.resolve(envFile))));
  const result=await prepareScheduledObservations();
  if(process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT,`org_ids=${result.orgIds.join(",")}\nplan=${JSON.stringify(result.plan)}\n`);
  console.log(JSON.stringify({windows:result.windowsProcessed,due:result.orgIds.length,maximumProviderRequests:result.maximumProviderRequests}));
}

// Shared by the read-only qualifier and the production transition. Never infer
// membership from a count. Historical observations attest to ingestion only.
const { createHmac } = require("node:crypto");
const { evaluateExpansionThresholds } = require("./expansionThresholds.cjs");
const MINIMUM_MINUTES = 12 * 60;
const DAY = 86400000;
const fail = code => { throw Object.assign(Error(code), { code }); };
const digest = (key, data) => createHmac("sha256", key).update(JSON.stringify(data)).digest("hex");

function checkObservations(runs, source, selection, minutes, started) {
  if (!Number.isSafeInteger(minutes) || minutes < MINIMUM_MINUTES) fail("observation_interval_required");
  if (runs?.length !== 2) fail("two_observations_required");
  const count = selection.selected[0].dog_count;
  const selected = Date.parse(selection.generated_at);
  if (!Number.isSafeInteger(count) || count < 1 || count > 250 || !(started < selected + DAY))
    fail("staging_selection_invalid");
  if (runs.filter(run => Date.parse(run.started_at) >= selected).length < 2) fail("two_observations_required");
  for (const run of runs) {
    const start = Date.parse(run.started_at), end = Date.parse(run.finished_at);
    if (!(selected <= start && start < end && end <= started) ||
        run.status !== "success" || !Number.isSafeInteger(run.fetched_count) || run.fetched_count < 1 ||
        run.fetched_count > 250 || run.filtered_count !== run.fetched_count ||
        Math.abs(run.fetched_count - count) > turnoverLimit(count) ||
        [run.failed_count, run.inserted_count, run.updated_count, run.stale_marked_count].some(value => value !== 0))
      fail("observation_evidence_mismatch");
  }
  if (source.last_sync_status !== "success" ||
      Date.parse(runs[0].started_at) !== Date.parse(source.last_sync_attempt_at) ||
      Date.parse(runs[0].finished_at) !== Date.parse(source.last_successful_sync_at)) fail("latest_attempt_mismatch");
  if (Math.abs(runs[0].fetched_count - runs[1].fetched_count) > turnoverLimit(count))
    fail("observation_evidence_mismatch");
  const elapsed = Date.parse(runs[0].started_at) - Date.parse(runs[1].finished_at);
  if (elapsed < minutes * 60000) fail("observation_interval_pending");
  return { runs, minimum_minutes: minutes, elapsed_ms: elapsed };
}

async function checkStaging(db, source, selection, minutes, started) {
  const { data, error } = await db.from("ingestion_runs")
    .select("started_at,finished_at,status,fetched_count,filtered_count,failed_count,inserted_count,updated_count,stale_marked_count,roster_fingerprint")
    .eq("ingestion_source_id", source.id).order("started_at", { ascending: false }).limit(2);
  if (error) fail("observation_read_failed");
  return checkObservations(data, source, selection, minutes, started);
}

// Count both sides of a replacement. A changed signature counts as a removal
// and an addition. This deliberately overestimates churn for edited listings.
const turnoverLimit = count => Math.min(5, Math.floor(count / 10));

function verifyDelta(previous, current, retained) {
  if (![previous, current, retained].every(Number.isSafeInteger) || previous < 1 || current < 1 ||
      previous > 250 || current > 250 || retained < 0 || retained > Math.min(previous, current))
    fail("invalid_roster_evidence");
  const removed = previous - retained, added = current - retained;
  if (removed + added > turnoverLimit(previous)) fail("staged_roster_changed");
  return { previous, current, retained, removed, added };
}

function reconcile(original, tokens, count) {
  const before = new Set(original), after = new Set(tokens);
  if (before.size !== count || original.length !== count || after.size !== tokens.length ||
      [...before,...after].some(token => !/^[a-f0-9]{64}$/.test(token))) fail("invalid_roster_evidence");
  return verifyDelta(count, after.size, tokens.filter(token => before.has(token)).length);
}

function signReport(key, selection, report, grant) {
  if (!key) fail("staging_evidence_key_required");
  const payload = { ...report };
  delete payload.pilot_signature;
  const scope = [grant.placement, grant.website, grant.adoptionOrigins, grant.imageOrigins];
  return digest(key, ["pilot-transition-v1", selection, payload, scope]);
}

async function verifyPromotion(client, row, selection, report, env, grant, now) {
  const proof = report.reconciliation;
  if (!proof || report.pilot_signature !== signReport(env.RESCUEGROUPS_API_KEY, selection, report, grant))
    fail("staging_signed_qualification_required");
  const org = selection.selected[0], evidence = report.organizations[0];
  const at = Date.parse(report.generated_at);
  const threshold = evaluateExpansionThresholds({ fetched: proof.fetched, candidateable: proof.candidateable,
    verified: proof.verified, gains: proof.gains, stateUncovered: proof.state_uncovered,
    scenarioCount: proof.scenario_count });
  if (selection.selected.length !== 1 || proof.source !== row.id || proof.shelter !== row.shelter_id ||
      proof.previous !== org.dog_count || proof.current !== evidence.fetched ||
      !(proof.started <= at && at <= now && now < proof.expires && proof.expires <= proof.started + DAY) ||
      now - at > 15 * 60000 || evidence.accepted !== report.summary.exact_expected_public_increase ||
      proof.fetched !== evidence.fetched || proof.verified !== evidence.accepted ||
      !threshold.eligible || proof.pathway !== threshold.pathway || proof.suitable !== proof.gains?.suitable)
    fail("staging_qualification_mismatch");
  verifyDelta(proof.previous, proof.current, proof.retained);
  const observations = await checkStaging(client, row, selection, proof.minimum_minutes, proof.started);
  if (JSON.stringify(observations.runs) !== JSON.stringify(proof.runs)) fail("staging_runs_changed");
  const { data, error } = await client.from("shelters").select("id,name,state,city,website,rescuegroups_org_id")
    .eq("id", row.shelter_id).single();
  if (error || !data || String(data.rescuegroups_org_id) !== String(org.org_id) || data.name !== org.name ||
      data.state !== org.state || data.city !== org.organization_city || data.website !== org.organization_url ||
      data.website !== grant.website) fail("staging_shelter_mismatch");
}

module.exports = { MINIMUM_MINUTES, checkObservations, checkStaging, reconcile, signReport, verifyPromotion };

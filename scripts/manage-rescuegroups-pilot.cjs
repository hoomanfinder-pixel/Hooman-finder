/* eslint-disable no-console */

require("dotenv").config({ path: ".env.local" });

const fs = require("fs");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");
const { verifyPromotion } = require("./pilot-observations.cjs");
const { ensureShelterForSource } = require("./rescuegroups-shelter-utils.cjs");
const { PILOT_MARKER, pilotGrant } = require("./rescuegroups-pilot-policy.cjs");
const { validateSelection, verifyRescueGroupsAuthorization } = require("./dry-run-rescuegroups-pilot.cjs");

const INPUT = process.env.RG_PILOT_SELECTION_PATH || path.join(process.cwd(), "reports", "rescuegroups-pilot-selection.json");
const QUALIFICATION_INPUT = process.env.RG_PILOT_DRY_RUN_REPORT_PATH || null;
const DISABLED_REASON = "Controlled multistate pilot: registered pending separately approved activation";
const STAGING_REASON = "Controlled multistate pilot: observing rosters without dog writes";
const CONFIRMATIONS = new Map([
  ["register-disabled", "REGISTER-DISABLED"],
  ["stage-cohort", "STAGE"],
  ["enroll-private", "ENROLL-PRIVATE"],
  ["enable-cohort", "ENABLE"],
]);
const MODES = new Set(["status", ...CONFIRMATIONS.keys(), "disable-cohort"]);
const EMERGENCY_CONFIRMATION = "YES-I-MEAN-DISABLE";

function parseArguments(argv) {
  const mode = argv[2] || "status";
  const cohortArgument = argv.find((value) => value.startsWith("--cohort="));
  const orgIdsArgument = argv.find((value) => value.startsWith("--org-ids="));
  const confirmArgument = argv.find((value) => value.startsWith("--confirm-production-change="));
  const quarantineArgument = argv.find((value) => value.startsWith("--emergency-quarantine="));
  const cohort = cohortArgument?.slice("--cohort=".length).trim().toUpperCase() || null;
  const orgIds = orgIdsArgument?.slice("--org-ids=".length).split(",").map((value) => value.trim()).filter(Boolean) || [];
  const confirmation = confirmArgument?.slice("--confirm-production-change=".length) || null;
  const quarantineConfirmation = quarantineArgument?.slice("--emergency-quarantine=".length) || null;
  if (!MODES.has(mode)) throw new Error("unsupported_mode");
  if (["stage-cohort", "enable-cohort", "enroll-private"].includes(mode) && Boolean(cohort) === Boolean(orgIds.length)) throw new Error("activation_requires_explicit_scope");
  if (mode === "disable-cohort" && (orgIds.length === 0 && !cohort || quarantineConfirmation !== EMERGENCY_CONFIRMATION)) throw new Error("emergency_quarantine_confirmation_required");
  return { mode, cohort, orgIds: [...new Set(orgIds)], confirmation, quarantineConfirmation };
}

function parseList(value) {
  return String(value || "").split(",").map((entry) => entry.trim()).filter(Boolean);
}

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function verifySourceChangeAuthorization(env, orgIds, action, now = Date.now()) {
  // A separate, scoped owner approval is required in addition to source
  // qualification and data-use authorization. Values are not generated here.
  const status = env.RG_SOURCE_CHANGE_AUTHORIZATION_STATUS;
  const reference = String(env.RG_SOURCE_CHANGE_AUTHORIZATION_ID || "").trim();
  const issuedAt = Date.parse(env.RG_SOURCE_CHANGE_AUTHORIZATION_ISSUED_AT || "");
  const expiresAt = Date.parse(env.RG_SOURCE_CHANGE_AUTHORIZATION_EXPIRES_AT || "");
  const actions = parseList(env.RG_SOURCE_CHANGE_AUTHORIZED_ACTIONS);
  const authorizedOrgIds = parseList(env.RG_SOURCE_CHANGE_AUTHORIZED_ORG_IDS);
  if (status !== "verified" || !reference || !Number.isFinite(issuedAt) || issuedAt > now || !Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > issuedAt + 30 * 24 * 60 * 60 * 1000) fail("source_change_authorization_missing_expired_or_unverified");
  if (!actions.includes(action) || orgIds.some((id) => !authorizedOrgIds.includes(id))) fail("source_change_authorization_scope_mismatch");
  return { reference, expiresAt: new Date(expiresAt).toISOString(), action };
}

function selectedForMutation(selection, args) {
  if (args.mode === "register-disabled") return selection.selected;
  if (["stage-cohort", "enable-cohort", "enroll-private"].includes(args.mode)) {
    const cohort = args.cohort && selection.cohorts.find(entry => entry.name === args.cohort);
    if (args.cohort && (!cohort?.organizations?.length || args.orgIds?.length)) fail("cohort_not_found");
    // Always take metadata from the validated selection, never the cohort copy.
    const scope = cohort ? cohort.organizations.map(org => String(org.org_id)) : args.orgIds;
    const ids = new Set(scope);
    const rows = selection.selected.filter(org => ids.has(String(org.org_id)));
    if (!ids.size || rows.length !== ids.size || ids.size !== scope.length) fail("activation_scope_not_in_qualified_selection");
    return rows;
  }
  return [];
}

function validateQualificationReport(report, selection, organizations, now = Date.now()) {
  if (!report || typeof report !== "object" || !report.summary || !Array.isArray(report.organizations)) fail("qualification_report_missing_or_malformed");
  const generatedAt = Date.parse(report.generated_at || "");
  if (!Number.isFinite(generatedAt) || now - generatedAt < -5 * 60_000 || now - generatedAt > 24 * 60 * 60 * 1000) fail("qualification_report_expired_or_invalid");
  const expectedFingerprint = `${selection.generated_at}:${selection.selected.map((org) => String(org.org_id)).sort().join(",")}`;
  if (report.mode !== "READ ONLY — NO SOURCE REGISTRATION, ACTIVATION, OR PUBLICATION" || report.selection_fingerprint !== expectedFingerprint || report.selection_generated_at !== selection.generated_at) fail("qualification_report_does_not_match_selection");
  if (report.summary.potential_duplicates !== 0 || report.summary.shelter_ambiguities_or_conflicts !== 0) fail("qualification_safety_checks_failed");
  const projected = report.summary.exact_expected_public_increase;
  if (!Number.isSafeInteger(projected) || projected < 1 || projected > 250) fail("qualification_candidate_limit_exceeded");
  const qualifiedById = new Map(report.organizations.map((row) => [String(row.org_id), row]));
  const selectedIds = selection.selected.map((org) => String(org.org_id)).sort();
  if (qualifiedById.size !== selectedIds.length || [...qualifiedById.keys()].sort().some((id, index) => id !== selectedIds[index])) fail("qualification_scope_mismatch");
  if (organizations.some((org) => !qualifiedById.has(String(org.org_id)))) fail("organization_missing_from_qualification_report");
  if (selection.selected.some(org => {
    const evidence = qualifiedById.get(String(org.org_id));
    return evidence.name !== org.name || evidence.state !== org.state;
  })) fail("qualification_identity_mismatch");
  if (report.organizations.some(row => !Number.isSafeInteger(row.fetched) || !Number.isSafeInteger(row.accepted) ||
      row.accepted < 1 || row.accepted > row.fetched)) fail("source_has_no_current_eligible_roster");
  if (report.organizations.reduce((n, row) => n + row.fetched, 0) > selection.limits.max_candidate_dogs ||
      projected > report.organizations.reduce((n, row) => n + row.accepted, 0)) fail("qualification_candidate_limit_exceeded");
  if (report.organizations.length !== selection.selected.length) fail("qualification_scope_mismatch");
  return true;
}

function validateOperation({ args, selection, qualificationReport, env, now = Date.now() }) {
  if (args.mode === "status") return { mode: "status", organizationIds: selection?.selected?.map((org) => String(org.org_id)) || [] };
  if (args.mode === "disable-cohort") {
    if (args.quarantineConfirmation !== EMERGENCY_CONFIRMATION) fail("emergency_quarantine_confirmation_required");
    let organizationIds = args.orgIds;
    if (!organizationIds.length && args.cohort) {
      const cohort = selection?.cohorts?.find((entry) => entry.name === args.cohort);
      if (!cohort?.organizations?.length) fail("quarantine_cohort_not_found");
      organizationIds = cohort.organizations.map((org) => String(org.org_id));
    }
    if (!organizationIds.length) fail("emergency_quarantine_confirmation_required");
    return { mode: "disable-cohort", organizationIds, emergency: true };
  }
  const selectionInfo = validateSelection(selection, { now });
  const organizations = selectedForMutation(selection, args);
  const organizationIds = organizations.map((org) => String(org.org_id));
  if (CONFIRMATIONS.has(args.mode)) {
    validateQualificationReport(qualificationReport, selection, organizations, now);
    verifyRescueGroupsAuthorization(env, organizationIds, now, "source-management");
    verifySourceChangeAuthorization(env, organizationIds, args.mode, now);
    if (args.confirmation !== CONFIRMATIONS.get(args.mode)) fail("explicit_production_change_confirmation_required");
    if (args.mode !== "register-disabled" && organizations.length !== 1) fail("advance_one_source_at_a_time");
    if (args.mode === "enable-cohort") {
      pilotGrant(env.RG_PILOT_PUBLIC_POLICY, organizations[0].org_id, organizations[0].state, now);
    }
  }
  if (selectionInfo.organizationIds.length > 2 || selectionInfo.candidateDogs > 250) fail("selection_limit_exceeded");
  return { mode: args.mode, organizationIds, emergency: false };
}

async function loadStatus(client, organizations) {
  const ids = organizations.map((org) => String(org.org_id));
  if (!ids.length) return [];
  const { data, error } = await client.from("ingestion_sources")
    .select("id,external_org_id,shelter_id,display_name,enabled,publication_eligible,last_sync_status,last_sync_attempt_at,last_successful_sync_at,disabled_reason")
    .eq("source_type", "rescuegroups")
    .in("external_org_id", ids);
  if (error) fail("source_registry_read_failed");
  return data || [];
}

async function registerDisabled(client, organizations) {
  const existing = await loadStatus(client, organizations);
  if (existing.length > 0) fail("selected_source_already_registered");
  for (const org of organizations) {
    const city = org.organization_city || org.city || null;
    const shelterId = await ensureShelterForSource(client, {
      rescuegroups_org_id: org.org_id,
      name: org.name,
      city,
      state: org.state,
      website: org.organization_url,
      apply_url: org.organization_url,
    });
    if (!shelterId) fail("shelter_resolution_failed");
    const { error } = await client.from("ingestion_sources").insert({
      source_type: "rescuegroups",
      external_org_id: org.org_id,
      shelter_id: shelterId,
      display_name: org.name,
      enabled: false,
      publication_eligible: false,
      last_sync_status: "disabled",
      disabled_reason: DISABLED_REASON,
    });
    if (error) fail("source_registration_failed");
  }
}

async function advanceCohort(client, organizations, mode, qualification, now, selection, env) {
  const status = await loadStatus(client, organizations);
  const byId = new Map(status.map(row => [String(row.external_org_id), row]));
  if (status.length !== organizations.length || byId.size !== status.length) fail("source_not_registered");
  const enrolling = mode === "enroll-private";
  const staging = mode === "stage-cohort";
  if ((staging || enrolling) && qualification.reconciliation) fail("fresh_staging_evidence_required");
  // Preflight every source before changing the first. A concurrent disable must win.
  for (const org of organizations) {
    const row = byId.get(String(org.org_id));
    if (!row?.shelter_id || row.display_name !== org.name || row.publication_eligible !== false ||
        row.enabled !== !staging || row.disabled_reason !== (staging ? DISABLED_REASON : STAGING_REASON) ||
        row.last_sync_status !== (staging ? "disabled" : "success")) fail("unexpected_pilot_state");
    if (staging) {
      if (row.last_sync_attempt_at || row.last_successful_sync_at) fail("source_already_attempted");
    } else if (!enrolling) {
      const grant = pilotGrant(env.RG_PILOT_PUBLIC_POLICY, org.org_id, org.state, now);
      await verifyPromotion(client, row, selection, qualification, env, grant, now);
    }
  }
  for (const row of status) {
    if (staging || enrolling) {
      let policy;
      try { policy = JSON.parse(env.RG_PILOT_PUBLIC_POLICY || ""); } catch { fail("pilot_policy_required"); }
      const { createObservationWindow, enrollObservationWindow } = await import("./privateObservationScheduler.mjs");
      const org = organizations.find(item => String(item.org_id) === String(row.external_org_id));
      const window = enrolling
        ? enrollObservationWindow({source:row,org,selection,qualification,policy,now,env})
        : createObservationWindow({ source:row, org, selection, qualification, policy, now });
      const { data, error } = await client.rpc(enrolling ? "enroll_private_expansion_observation" : "stage_private_expansion_observation_window", {
        ...(enrolling ? {p_previous_finish:row.last_successful_sync_at} : {}),
        p_source_id:window.source_id,
        p_external_org_id:window.external_org_id,
        p_shelter_id:window.shelter_id,
        p_display_name:org.name,
        p_selection_fingerprint:window.selection_fingerprint,
        p_authorization_fingerprint:window.authorization_fingerprint,
        p_selection_generated_at:window.selection_generated_at,
        p_selected_dog_count:window.selected_dog_count,
        p_expires_at:window.expires_at,
      });
      if (error || typeof data !== "string" || !/^[0-9a-f-]{36}$/i.test(data)) fail("private_observation_window_stage_failed");
      continue;
    }
    const update = { publication_eligible: true, disabled_reason: PILOT_MARKER };
    let query = client.from("ingestion_sources").update(update).eq("id", row.id)
      .eq("source_type", "rescuegroups").eq("external_org_id", row.external_org_id)
      .eq("shelter_id", row.shelter_id).eq("display_name", row.display_name)
      .eq("enabled", row.enabled).eq("publication_eligible", false)
      .eq("last_sync_status", row.last_sync_status).eq("disabled_reason", row.disabled_reason);
    for (const field of ["last_sync_attempt_at", "last_successful_sync_at"]) {
      query = query.eq(field, row[field]);
    }
    const { data, error } = await query.select("id").single();
    if (error || data?.id !== row.id) fail("pilot_transition_failed_check_cohort_status");
  }
}

async function quarantineByOrgIds(client, orgIds) {
  const { data, error } = await client.from("ingestion_sources")
    .select("id,external_org_id")
    .eq("source_type", "rescuegroups")
    .in("external_org_id", orgIds);
  if (error) fail("source_registry_read_failed");
  const byExternalId = new Map((data || []).map((row) => [String(row.external_org_id), row]));
  if (orgIds.some((id) => !byExternalId.has(id))) fail("quarantine_source_not_registered");
  for (const id of orgIds) {
    const row = byExternalId.get(id);
    const { error: updateError } = await client.from("ingestion_sources").update({
      enabled: false,
      publication_eligible: false,
      last_sync_status: "disabled",
      disabled_reason: "Emergency quarantine: explicitly disabled by operator",
    }).eq("id", row.id);
    if (updateError) fail("source_quarantine_failed");
  }
}

async function productionReadiness(env, selection) {
  const { readOperatorEvidence } = await import("./expansionReadiness.mjs");
  return readOperatorEvidence(env, env.RG_PILOT_MONITOR_PATH, env.RG_PILOT_SYNC_STATUS_PATH, selection);
}

async function runManager({ args, selection, qualificationReport, env = process.env, now, createDbClient = createClient,
  checkReadiness = productionReadiness } = {}) {
  const plan = validateOperation({ args, selection, qualificationReport, env, now });
  if (!env.VITE_SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) fail("missing_database_configuration");
  const client = createDbClient(env.VITE_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  if (plan.mode === "register-disabled") await registerDisabled(client, selectedForMutation(selection, args));
  if (["stage-cohort", "enable-cohort", "enroll-private"].includes(plan.mode)) {
    if (plan.mode === "enable-cohort") {
      const result = await checkReadiness(env, selection);
      if (result?.inventory_ready !== true || !Number.isSafeInteger(result.public_dogs) ||
          result.public_dogs !== qualificationReport.reconciliation?.baseline) fail("expansion_not_ready");
      if (qualificationReport.reconciliation?.pathway === "small_uncovered_state") {
        const org = selectedForMutation(selection, args)[0];
        if (!org || result.public_dogs_by_state?.[org.state] !== 0 || result.unresolved_public_placements !== 0)
          fail("small_source_state_coverage_changed");
      }
      // I/O may cross the authorization or selection deadline.
      validateOperation({ args, selection, qualificationReport, env, now });
    }
    await advanceCohort(client, selectedForMutation(selection, args), plan.mode, qualificationReport, now ?? Date.now(), selection, env);
  }
  if (plan.mode === "disable-cohort") await quarantineByOrgIds(client, plan.organizationIds);
  const organizations = plan.mode === "disable-cohort"
    ? plan.organizationIds.map((org_id) => ({ org_id }))
    : (selection?.selected || []).filter((org) => plan.organizationIds.includes(String(org.org_id)));
  const status = await loadStatus(client, organizations);
  return {
    mode: plan.mode,
    registered: status.length,
    enabled: status.filter((row) => row.enabled).length,
    publication_eligible: status.filter((row) => row.publication_eligible).length,
    success: status.filter((row) => row.last_sync_status === "success").length,
    failed: status.filter((row) => ["failed", "partial"].includes(row.last_sync_status)).length,
  };
}

function main() {
  const args = parseArguments(process.argv);
  const selection = args.mode === "disable-cohort" && args.orgIds.length > 0 ? null : JSON.parse(fs.readFileSync(INPUT, "utf8"));
  const qualificationReport = CONFIRMATIONS.has(args.mode)
    ? JSON.parse(fs.readFileSync(QUALIFICATION_INPUT || "", "utf8"))
    : null;
  return runManager({ args, selection, qualificationReport }).then((result) => {
    console.log(JSON.stringify(result, null, 2));
  });
}

if (require.main === module) {
  main().catch((error) => {
    console.error(JSON.stringify({ source_management: "failed_closed", code: String(error?.code || "unexpected_error").slice(0, 100) }));
    process.exitCode = 1;
  });
}

module.exports = {
  EMERGENCY_CONFIRMATION,
  parseArguments,
  runManager,
  validateOperation,
  validateQualificationReport,
  verifySourceChangeAuthorization,
};

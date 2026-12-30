// A managed pilot must retain this marker after promotion. No grant, key,
// destination, or dog data is stored in the public source registry.
const PILOT_MARKER = "Controlled multistate pilot: per-listing verification required";

function pilotGrant(raw, orgId, state, now = Date.now()) {
  let policy;
  try { policy = JSON.parse(raw); } catch { throw Error("pilot_policy_required"); }
  const grant = policy?.organizations?.[orgId];
  const eligibility = grant?.eligibility;
  const checked = Date.parse(eligibility?.checked_at || "");
  const expires = Date.parse(eligibility?.expires_at || "");
  if (!eligibility || eligibility.status !== "verified" || String(eligibility.org_id) !== String(orgId) ||
      !Number.isFinite(checked) || checked > now || !Number.isFinite(expires) || expires <= now ||
      expires <= checked || expires - checked > 30 * 24 * 60 * 60 * 1000 ||
      typeof eligibility.evidence !== "string" || !eligibility.evidence.trim())
    throw Error("organization_eligibility_missing_expired_or_unverified");
  if (policy?.terms !== "2026-11-24" || policy.reviewed !== true ||
      !grant || !/^[A-Z]{2}$/.test(state) || grant.placement !== state ||
      grant.display !== true || grant.images !== true || grant.probe !== true ||
      typeof grant.evidence !== "string" || !grant.evidence.trim() ||
      !/^https:\/\//.test(grant.website) ||
      ![grant.adoptionOrigins, grant.imageOrigins].every(origins =>
        Array.isArray(origins) && origins.length && origins.every(origin =>
          /^https:\/\/[a-z0-9.-]+$/.test(origin)))) throw Error("pilot_rights_required");
  const { verifyRescueGroupsAuthorization } = require("./dry-run-rescuegroups-pilot.cjs");
  verifyRescueGroupsAuthorization(policy.authorization || {}, [String(orgId)], now, "publication");
  return grant;
}

async function screenPilot({ rescue, dogs, existing, get, policy }) {
  const { verifyListing } = await import("./inventoryProviders.mjs");
  const org = rescue.rescueGroupsOrgId;
  const grant = pilotGrant(policy, org, rescue.state);
  const links = new Map();
  for (const dog of dogs) {
    for (const url of [dog.adoption_url, dog.photo_url]) links.set(url, (links.get(url) || 0) + 1);
  }
  const screened = [];
  for (const dog of dogs) {
    const id = String(dog.rescuegroups_id);
    const same = row => String(row.rescuegroups_id) === id ||
      (row.source === "rescuegroups" && String(row.external_id) === id);
    const hits = existing.filter(same);
    if (hits.length > 1 || hits.some(row => row.ingestion_source_id !== rescue.ingestionSourceId ||
        String(row.rescuegroups_org_id) !== org || String(row.rescuegroups_id) !== id ||
        String(row.external_id) !== id)) throw Error("pilot_identity_conflict");
    let reason = dog._publicationFilterReason;
    if (!reason && (dog.shelter_name !== rescue.name || dog._sourceLocationStatus !== "resolved" ||
        dog.source_location_state !== grant.placement || !dog.description)) reason = "unverified listing details";
    if (!reason && (links.get(dog.adoption_url) !== 1 || links.get(dog.photo_url) !== 1 ||
        existing.some(row => !same(row) && (row.adoption_url === dog.adoption_url ||
          row.photo_url === dog.photo_url)))) reason = "duplicate destination or photo";
    if (!reason) {
      pilotGrant(policy, org, rescue.state);
      const verdict = await verifyListing(dog, grant, get);
      if (verdict !== "verified") reason = "pilot verification " + verdict;
    }
    // Even an overinclusive provider response must not introduce a foster
    // address, precise coordinates or a location identifier to the pilot.
    const row = { ...dog, _publicationFilterReason: reason };
    for (const key of ["id", "city", "postal_code", "latitude", "longitude", "name"]) {
      delete row["source_location_" + key];
    }
    screened.push(row);
  }
  pilotGrant(policy, org, rescue.state);
  return screened;
}

module.exports = { PILOT_MARKER, pilotGrant, screenPilot };

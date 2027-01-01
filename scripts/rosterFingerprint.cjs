// Private, keyed roster evidence. Raw IDs and listing facts stay in memory.
const { createHmac } = require("node:crypto");

const VOLATILE_FIELDS = new Set([
  "ingestion_sources", "last_checked_at", "last_seen_at", "source_location_checked_at",
]);

function token(key, orgId, dog, grant, legacy = false) {
  if (!key || !orgId || !dog || typeof dog !== "object") throw Error("roster_fingerprint_input_invalid");
  const facts = legacy
    ? [String(orgId), grant, dog.rescuegroups_id, dog.name, dog.adoption_url, dog.photo_url,
      dog.shelter_website, dog.source_updated_at, dog.description, dog.source_location_state]
    : ["listing-v2", String(orgId), grant, Object.entries(dog).filter(([field]) => !VOLATILE_FIELDS.has(field))];
  return createHmac("sha256", key).update(JSON.stringify(facts)).digest("hex");
}

function tokens(key, orgId, dogs, grant, legacy = false) {
  if (!Array.isArray(dogs) || dogs.length < 1) throw Error("roster_fingerprint_input_invalid");
  const ids = dogs.map(dog => String(dog.rescuegroups_id || ""));
  if (ids.some(id => !id) || new Set(ids).size !== ids.length) throw Error("roster_fingerprint_roster_invalid");
  return dogs.map(dog => token(key, orgId, dog, legacy ? grant : grantScope(grant), legacy));
}

function grantScope(grant) {
  return {
    placement: grant?.placement,
    website: grant?.website,
    adoptionOrigins: [...(grant?.adoptionOrigins || [])].sort(),
    imageOrigins: [...(grant?.imageOrigins || [])].sort(),
    display: grant?.display,
    images: grant?.images,
    probe: grant?.probe,
  };
}

function fingerprint(key, orgId, dogs, grant) {
  return createHmac("sha256", key).update(JSON.stringify(["roster-v1", String(orgId), grantScope(grant),
    tokens(key, orgId, dogs, grant).sort()])).digest("hex");
}

module.exports = { token, tokens, fingerprint, grantScope };

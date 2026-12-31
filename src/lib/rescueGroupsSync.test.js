import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
  applyPublicationFilterToExistingUpdate,
  applySourceDescriptionProvenance,
  buildExistingDogUpdate,
  buildRequestBody,
  fetchOnePageForRescue,
  getDogPublicationFilterReason,
  mapAnimalToDogRow,
  mergeManagedRescues,
  privateObservationDeferral,
  safeSourceErrorCategory,
  syncConfiguredRescues,
  writeSyncHealthArtifact,
} = require("../../sync-rescuegroups-dogs.cjs");
const {
  computeSourceContentHash,
  computeTextContentHash,
} = require("../../scripts/dog-enrichment-hash.cjs");
const {
  AI_ENRICHMENT_VERSION,
  getEnrichmentEligibilityReason,
} = require("../../scripts/enrich-dogs-ai.cjs");

const silentLogger = {
  log() {},
  warn() {},
  error() {},
};

function rescue(name, orgId) {
  return { name, rescueGroupsOrgId: orgId };
}

test("staged private observations defer until 12 hours after the previous complete finish", () => {
  const finished = Date.parse("2026-12-31T00:00:39.579Z");
  const staged = {
    ...rescue("Last Hope", "6690"),
    publicationEligible: false,
    disabledReason: "Controlled multistate pilot: observing rosters without dog writes",
    ingestionSourceState: { publication_eligible: false, last_successful_sync_at: new Date(finished).toISOString() },
  };
  assert.deepEqual(privateObservationDeferral(staged, finished + 11 * 60 * 60 * 1000), {
    status: "deferred",
    error_category: "private_observation_interval_pending",
    deferred_until: "2026-12-31T12:00:39.579Z",
  });
  assert.equal(privateObservationDeferral(staged, finished + 12 * 60 * 60 * 1000), null);
  assert.equal(privateObservationDeferral({ ...staged, disabledReason: "other private source" }, finished), null);
  assert.equal(privateObservationDeferral({ ...staged, ingestionSourceState: {} }, finished), null);
  assert.equal(privateObservationDeferral({ ...staged, ingestionSourceState: { publication_eligible: false, last_sync_status: "success" } }, finished).status, "unverified");
  assert.equal(privateObservationDeferral({ ...staged, ingestionSourceState: { last_sync_status: "success", last_successful_sync_at: "invalid" } }, finished).status, "unverified");
});

test("early staged observation deferral creates no run, provider request, or inventory write", async () => {
  const events = [];
  const result = await syncConfiguredRescues({
    rescues: [{
      ...rescue("Last Hope", "6690"),
      enabled: true,
      publicationEligible: false,
      disabledReason: "Controlled multistate pilot: observing rosters without dog writes",
      supabaseShelterId: "shelter-6690",
      ingestionSourceState: { publication_eligible: false, last_successful_sync_at: new Date(Date.now() - 60_000).toISOString() },
    }],
    fetchDogs: async () => { events.push("fetch"); return []; },
    attachShelters: async () => { events.push("attach"); },
    upsert: async () => { events.push("upsert"); return { inserted: 0, updated: 0, failed: 0 }; },
    markUnavailable: async () => { events.push("stale"); },
    onRunStart: async () => { events.push("run"); return "run"; },
    logger: silentLogger,
  });
  assert.deepEqual(events, []);
  assert.equal(result.sourceOutcomes[0].status, "deferred");
  assert.equal(result.sourceOutcomes[0].error_category, "private_observation_interval_pending");
  assert.equal(result.sourceOutcomes[0].publication_eligible, false);
  assert.ok(Date.parse(result.sourceOutcomes[0].deferred_until) > Date.now());
});

function existingDog(overrides = {}) {
  return {
    description: "Existing description",
    breed: "Labrador Retriever",
    age_text: "4 Years",
    age_years: 4,
    gender: "Male",
    size: "Large",
    ...overrides,
  };
}

test("a sparse re-sync cannot erase a populated breed", () => {
  const update = buildExistingDogUpdate(
    { rescuegroups_id: "dog-1", breed: null },
    existingDog()
  );

  assert.equal(Object.hasOwn(update, "breed"), false);
});

test("a sparse re-sync preserves age, gender, size, shelter website, city, and source timestamp", () => {
  const update = buildExistingDogUpdate(
    {
      rescuegroups_id: "dog-1",
      age_text: " ",
      age_years: null,
      gender: null,
      size: "",
      shelter_website: null,
      placement_city: undefined,
      source_updated_at: null,
    },
    existingDog()
  );

  for (const field of [
    "age_text",
    "age_years",
    "gender",
    "size",
    "shelter_website",
    "placement_city",
    "source_updated_at",
  ]) {
    assert.equal(Object.hasOwn(update, field), false, `${field} must be omitted`);
  }
});

test("real changed source values still update normally", () => {
  const changedValues = {
    breed: "German Shepherd Dog",
    age_text: "5 Years",
    age_years: 5,
    gender: "Female",
    size: "Medium",
    shelter_website: "https://rescue.example.org",
    source_updated_at: "2026-08-09T12:00:00.000Z",
  };

  const update = buildExistingDogUpdate(
    { rescuegroups_id: "dog-1", ...changedValues },
    existingDog()
  );

  for (const [field, value] of Object.entries(changedValues)) {
    assert.deepEqual(update[field], value);
  }
});

test("unchanged imported biography establishes provenance without changing content", () => {
  const description = "A source-provided biography.";
  const update = applySourceDescriptionProvenance(
    { description },
    existingDog({ description, source_description_hash: null })
  );

  assert.equal(update.description, description);
  assert.equal(update.source_description_hash, computeTextContentHash(description));
  assert.equal(update.source_description_conflict, false);
});

test("a changed upstream biography replaces unchanged source text and changes the enrichment hash", () => {
  const previous = "Previous source biography.";
  const incoming = "Updated source biography with new dog-specific evidence.";
  const existing = existingDog({
    description: previous,
    source_description_hash: computeTextContentHash(previous),
    ai_enriched_at: "2026-10-05T00:00:00.000Z",
    ai_enrichment_version: AI_ENRICHMENT_VERSION,
  });
  existing.source_content_hash = computeSourceContentHash(existing);
  existing.ai_enriched_source_hash = existing.source_content_hash;

  const update = buildExistingDogUpdate(
    { rescuegroups_id: "dog-1", rescuegroups_org_id: "6172", description: incoming },
    existing
  );
  const updated = { ...existing, ...update };

  assert.equal(update.description, incoming);
  assert.equal(update.source_description_hash, computeTextContentHash(incoming));
  assert.equal(update.source_description_conflict, false);
  assert.notEqual(updated.source_content_hash, existing.ai_enriched_source_hash);
  assert.equal(getEnrichmentEligibilityReason(updated), "content_changed");
});

test("a possible local biography edit is preserved and its source conflict is observable", () => {
  const previousSource = "Previous source biography.";
  const localEdit = "Founder-edited local biography.";
  const incomingSource = "New upstream source biography.";
  const update = buildExistingDogUpdate(
    { rescuegroups_id: "dog-1", rescuegroups_org_id: "6172", description: incomingSource },
    existingDog({
      description: localEdit,
      source_description_hash: computeTextContentHash(previousSource),
    })
  );

  assert.equal(Object.hasOwn(update, "description"), false);
  assert.equal(update.source_description_hash, computeTextContentHash(incomingSource));
  assert.equal(update.source_description_conflict, true);
});

test("the first provenance-aware sync fails safe when stored and incoming biographies differ", () => {
  const update = buildExistingDogUpdate(
    { rescuegroups_id: "dog-1", rescuegroups_org_id: "6172", description: "Incoming source biography." },
    existingDog({ description: "Unattributed existing biography.", source_description_hash: null })
  );

  assert.equal(Object.hasOwn(update, "description"), false);
  assert.equal(update.source_description_conflict, true);
});

test("a sparse biography response preserves stored description provenance", () => {
  const previousHash = computeTextContentHash("Existing source biography.");
  const update = buildExistingDogUpdate(
    { rescuegroups_id: "dog-1", rescuegroups_org_id: "6172", description: null },
    existingDog({
      description: "Existing source biography.",
      source_description_hash: previousHash,
      source_description_conflict: false,
    })
  );

  assert.equal(Object.hasOwn(update, "description"), false);
  assert.equal(Object.hasOwn(update, "source_description_hash"), false);
  assert.equal(Object.hasOwn(update, "source_description_conflict"), false);
});

test("animal location is retained separately and organization city is not treated as dog placement", () => {
  const mapped = mapAnimalToDogRow(
    {
      id: "dog-location",
      attributes: { name: "Scout" },
      relationships: {
        orgs: { data: [{ type: "orgs", id: "159" }] },
        locations: { data: [{ type: "locations", id: "loc-1" }] },
      },
    },
    [
      { type: "orgs", id: "159", attributes: { city: "Headquarters", state: "CA" } },
      { type: "locations", id: "loc-1", attributes: { city: "Foster City", state: "ca", postalcode: "94404", lat: 37.56, lon: -122.27 } },
    ],
    { ...rescue("Example Rescue", "159"), state: "CA" }
  );

  assert.equal(mapped.source_location_city, "Foster City");
  assert.equal(mapped.source_location_state, "CA");
  assert.equal(mapped.source_location_id, "loc-1");
  assert.equal(mapped.source_location_provenance, "rescuegroups:animal.locations");
  assert.equal(mapped.placement_city, null);
  assert.equal(mapped.placement_state, "CA");
});

test("RescueGroups preserves older-kids-only source evidence alongside a broad positive boolean", () => {
  const mapped = mapAnimalToDogRow(
    {
      id: "19743030",
      attributes: {
        name: "ADELINE",
        isKidsOk: true,
        qualities: ["needsCompanionAnimal", "olderKidsOnly", "playful", "timid"],
      },
    },
    [],
    { ...rescue("Ewenity Farm Border Collie Haven, Inc.", "5510"), state: "FL" }
  );

  assert.equal(mapped.good_with_kids, true);
  assert.deepEqual(mapped.qualities, ["needsCompanionAnimal", "olderKidsOnly", "playful", "timid"]);
});

test("multiple animal locations are not flattened by arbitrary relationship ordering", () => {
  const mapped = mapAnimalToDogRow(
    {
      id: "dog-multiple",
      attributes: { name: "Scout" },
      relationships: { locations: { data: [
        { type: "locations", id: "loc-2" },
        { type: "locations", id: "loc-1" },
      ] } },
    },
    [
      { type: "locations", id: "loc-1", attributes: { city: "One" } },
      { type: "locations", id: "loc-2", attributes: { city: "Two" } },
    ],
    { ...rescue("Example Rescue", "159"), state: "CA" }
  );

  assert.equal(mapped.source_location_id, null);
  assert.equal(mapped.source_location_city, null);
  assert.equal(mapped.source_location_provenance, "rescuegroups:animal.locations:multiple");
  assert.equal(mapped._sourceLocationStatus, "multiple");
});

test("missing or incomplete location responses preserve existing source geography", () => {
  for (const animal of [
    { id: "missing", attributes: { name: "Missing" } },
    { id: "incomplete", attributes: { name: "Incomplete" }, relationships: { locations: { data: [{ type: "locations", id: "not-included" }] } } },
  ]) {
    const mapped = mapAnimalToDogRow(animal, [], { ...rescue("Example Rescue", "159"), state: "CA" });
    const update = buildExistingDogUpdate(mapped, existingDog({
      source_location_id: "old-location",
      source_location_city: "Old City",
    }));
    assert.equal(mapped._sourceLocationStatus, "incomplete");
    assert.equal(Object.hasOwn(update, "source_location_id"), false);
    assert.equal(Object.hasOwn(update, "source_location_city"), false);
    assert.equal(Object.hasOwn(update, "source_location_checked_at"), false);
  }
});

test("an explicit location removal clears stale source geography", () => {
  const mapped = mapAnimalToDogRow(
    { id: "removed", attributes: { name: "Removed" }, relationships: { locations: { data: [] } } },
    [],
    { ...rescue("Example Rescue", "159"), state: "CA" }
  );
  const update = buildExistingDogUpdate(mapped, existingDog());

  assert.equal(update.source_location_id, null);
  assert.equal(update.source_location_city, null);
  assert.equal(update.source_location_provenance, "rescuegroups:animal.locations:absent");
  assert.ok(update.source_location_checked_at);
});

test("a complete response that omits a requested null location clears stale source geography", () => {
  const mapped = mapAnimalToDogRow(
    { id: "removed-by-omission", attributes: { name: "Removed" } },
    [],
    { ...rescue("Example Rescue", "159"), state: "CA" },
    { locationRelationshipRequested: true }
  );
  const update = buildExistingDogUpdate(mapped, existingDog());

  assert.equal(mapped._sourceLocationStatus, "absent");
  assert.equal(update.source_location_id, null);
  assert.equal(update.source_location_provenance, "rescuegroups:animal.locations:absent");
});

test("a changed or conflicting animal location updates source evidence but not legacy display placement", () => {
  const mapped = mapAnimalToDogRow(
    {
      id: "changed",
      attributes: { name: "Changed" },
      relationships: { locations: { data: [{ type: "locations", id: "new" }] } },
    },
    [{ type: "locations", id: "new", attributes: { name: "Lake County", city: "Tampa", state: "FL" } }],
    { ...rescue("Example Rescue", "159"), city: "Orlando", state: "FL" }
  );
  const update = buildExistingDogUpdate(mapped, existingDog({ placement_city: "Orlando", placement_state: "FL" }));

  assert.equal(update.source_location_id, "new");
  assert.equal(update.source_location_name, "Lake County");
  assert.equal(update.source_location_city, "Tampa");
  assert.equal(Object.hasOwn(update, "placement_city"), false);
  assert.equal(Object.hasOwn(update, "placement_state"), false);
});

test("existing publication placement and availability behavior stays unchanged", () => {
  const mapped = mapAnimalToDogRow(
    {
      id: "existing-public",
      attributes: { name: "Scout" },
      relationships: { locations: { data: [{ type: "locations", id: "location" }] } },
    },
    [{ type: "locations", id: "location", attributes: { city: "New City", state: "TX" } }],
    { ...rescue("Example Rescue", "159"), state: "TX" }
  );
  const update = buildExistingDogUpdate(mapped, existingDog({
    placement_city: "Legacy City",
    placement_state: "TX",
    placement_location: "Legacy City, TX",
  }));

  assert.equal(Object.hasOwn(update, "placement_city"), false);
  assert.equal(Object.hasOwn(update, "placement_state"), false);
  assert.equal(Object.hasOwn(update, "placement_location"), false);
  assert.equal(update.placement_type, "Shelter");
  assert.equal(update.adoptable, true);
  assert.equal(update.availability_status, "available");
});

test("location collection is privacy-minimized and excluded from AI content hashing", () => {
  const request = buildRequestBody(rescue("Example Rescue", "159"));
  assert.ok(request.data.include.includes("locations"));
  assert.deepEqual(request.data.fields.locations, [
    "name", "city", "state", "postalcode", "lat", "lon", "coordinates",
  ]);
  for (const privateField of ["street", "phone", "phoneExt", "email"]) {
    assert.equal(request.data.fields.locations.includes(privateField), false);
  }
  assert.equal(request.data.include.includes("fosters"), false);

  const before = buildExistingDogUpdate(
    { rescuegroups_id: "dog-hash", _sourceLocationStatus: "resolved", source_location_city: "New City" },
    existingDog({ source_content_hash: "ignored" })
  ).source_content_hash;
  const after = buildExistingDogUpdate(
    { rescuegroups_id: "dog-hash", _sourceLocationStatus: "resolved", source_location_city: "Other City" },
    existingDog({ source_content_hash: "ignored" })
  ).source_content_hash;
  assert.equal(before, after);
});

test("scheduled requests explicitly include the organization adoption URL", () => {
  const request = buildRequestBody(rescue("Example Rescue", "159"));

  assert.ok(request.data.fields.orgs.includes("adoptionUrl"));
});

test("explicit false compatibility values survive mapping and existing-row updates", () => {
  const mapped = mapAnimalToDogRow(
    {
      id: "dog-1",
      attributes: {
        name: "Scout",
        isDogsOk: false,
        isCatsOk: false,
        isKidsOk: false,
      },
    },
    [],
    rescue("Source A", "1")
  );
  const update = buildExistingDogUpdate(mapped, existingDog());

  assert.equal(update.good_with_dogs, false);
  assert.equal(update.good_with_cats, false);
  assert.equal(update.good_with_kids, false);
});

test("organization adoption URL is a safe fallback when an animal has no listing URL", () => {
  const mapped = mapAnimalToDogRow(
    {
      id: "dog-org-fallback",
      attributes: { name: "Scout", locationState: "CA" },
      relationships: { orgs: { data: [{ type: "orgs", id: "159" }] } },
    },
    [{
      type: "orgs",
      id: "159",
      attributes: { name: "Example Rescue", url: "https://example.org/adopt" },
    }],
    rescue("Example Rescue", "159")
  );

  assert.equal(mapped.adoption_url, "https://example.org/adopt");
});

test("Back The Blue's corrected organization form maps to both source and adoption URLs", () => {
  const currentApplicationUrl = "https://backthebluepetrescue.org/dog-adoption-application/";
  const mapped = mapAnimalToDogRow(
    {
      id: "dog-back-the-blue",
      attributes: { name: "Scout" },
      relationships: { orgs: { data: [{ type: "orgs", id: "8755" }] } },
    },
    [{
      type: "orgs",
      id: "8755",
      attributes: {
        name: "Back The Blue Pet Rescue",
        adoptionUrl: "https://backthebluepetrescue.org/adoption-application/",
        url: "https://backthebluepetrescue.org/",
      },
    }],
    rescue("Back The Blue Pet Rescue", "8755")
  );

  assert.equal(mapped.source_url, currentApplicationUrl);
  assert.equal(mapped.adoption_url, currentApplicationUrl);
});

test("scheduled mapping preserves valid organization websites and animal adoption URLs", () => {
  const adoptionUrl = "https://example.org/dogs/scout";
  const organizationUrl = "https://example.org/about";
  const mapped = mapAnimalToDogRow(
    {
      id: "dog-valid-org-url",
      attributes: { name: "Scout", url: adoptionUrl },
      relationships: { orgs: { data: [{ type: "orgs", id: "159" }] } },
    },
    [{ type: "orgs", id: "159", attributes: { url: organizationUrl } }],
    rescue("Example Rescue", "159")
  );

  assert.equal(mapped.source_url, adoptionUrl);
  assert.equal(mapped.adoption_url, adoptionUrl);
  assert.equal(mapped.shelter_website, organizationUrl);
});

test("Project Hope fallback replaces a bare organization scheme during normal updates", () => {
  const adoptionUrl = "https://projecthoperescue.org/dogs/scout";
  const mapped = mapAnimalToDogRow(
    {
      id: "dog-project-hope",
      attributes: { name: "Scout", url: adoptionUrl },
      relationships: { orgs: { data: [{ type: "orgs", id: "6454" }] } },
    },
    [{ type: "orgs", id: "6454", attributes: { url: "http://" } }],
    rescue("Project Hope Animal Rescue", "6454")
  );
  const update = buildExistingDogUpdate(
    mapped,
    existingDog({ shelter_website: "http://" })
  );

  assert.equal(mapped.source_url, adoptionUrl);
  assert.equal(mapped.adoption_url, adoptionUrl);
  assert.equal(mapped.shelter_website, "https://projecthoperescue.org");
  assert.equal(update.shelter_website, "https://projecthoperescue.org");
  assert.equal(Object.hasOwn(update, "_shelterWebsiteStatus"), false);
});

test("other organizations clear bare schemes without receiving Project Hope's fallback", () => {
  const mapped = mapAnimalToDogRow(
    {
      id: "dog-other-invalid-org-url",
      attributes: { name: "Scout", url: "https://example.org/dogs/scout" },
      relationships: { orgs: { data: [{ type: "orgs", id: "159" }] } },
    },
    [{ type: "orgs", id: "159", attributes: { website: "https://" } }],
    rescue("Example Rescue", "159")
  );
  const update = buildExistingDogUpdate(
    mapped,
    existingDog({ shelter_website: "https://" })
  );

  assert.equal(mapped.shelter_website, null);
  assert.equal(update.shelter_website, null);
  assert.notEqual(update.shelter_website, "https://projecthoperescue.org");
});

test("configured publication state codes are persisted in canonical uppercase form", () => {
  const mapped = mapAnimalToDogRow(
    { id: "dog-state", attributes: { name: "Scout", locationState: "Ny" } },
    [],
    { ...rescue("Example Rescue", "159"), state: "Ca" }
  );

  assert.equal(mapped.placement_state, "CA");
  assert.equal(mapped.placement_city, null);
});

test("obvious non-animal roster placeholders are rejected", () => {
  const base = {
    rescuegroups_id: "dog-placeholder",
    external_id: "dog-placeholder",
    photo_url: "https://images.example.org/dog.jpg",
    adoptable: true,
    adoption_pending: false,
    availability_status: "available",
  };

  for (const name of ["FOSTERS NEEDED!", "More Dogs Soon", "Get pre-approved"]) {
    assert.equal(getDogPublicationFilterReason({ ...base, name }), "placeholder-like name");
  }
  assert.equal(getDogPublicationFilterReason({ ...base, name: "Foster" }), null);
});

test("an existing dog that newly fails publication filtering is made nonpublic", () => {
  const update = applyPublicationFilterToExistingUpdate(
    { adoptable: true, adoption_pending: false, availability_status: "available" },
    "placeholder-like name"
  );

  assert.equal(update.adoptable, false);
  assert.equal(update.availability_status, "unavailable");
  assert.match(update.unavailable_reason, /placeholder-like name/);
});

test("database registry adds dynamic sources and remains the source kill switch", () => {
  const managed = mergeManagedRescues(
    [{ name: "Legacy Static Source", rescueGroupsOrgId: "1", state: "MI" }],
    [
      { id: "source-1", external_org_id: "1", shelter_id: "shelter-1", display_name: "Legacy Static Source", enabled: false, publication_eligible: false, disabled_reason: "paused" },
      { id: "source-2", external_org_id: "2", shelter_id: "shelter-2", display_name: "Dynamic Pilot Source", enabled: true, publication_eligible: true },
    ],
    [
      { id: "shelter-1", city: "Detroit", state: "MI" },
      { id: "shelter-2", city: "Austin", state: "TX", website: "https://example.org" },
    ]
  );

  assert.equal(managed.length, 2);
  assert.equal(managed[0].enabled, false);
  assert.equal(managed[0].disabledReason, "paused");
  assert.equal(managed[1].name, "Dynamic Pilot Source");
  assert.equal(managed[1].state, "TX");
  assert.equal(managed[1].rescueGroupsOrgId, "2");
  assert.equal(managed[1].supabaseShelterId, "shelter-2");
});

test("normal existing-row updates remain intact and populated descriptions stay frozen", () => {
  const update = buildExistingDogUpdate(
    {
      rescuegroups_id: "dog-1",
      name: "Scout Updated",
      description: "Incoming changed description",
      adoptable: true,
      adoption_pending: false,
      energy_level: "High",
      shelter_id: "shelter-1",
    },
    existingDog()
  );

  assert.equal(update.name, "Scout Updated");
  assert.equal(update.adoptable, true);
  assert.equal(update.adoption_pending, false);
  assert.equal(update.energy_level, "High");
  assert.equal(update.shelter_id, "shelter-1");
  assert.equal(Object.hasOwn(update, "description"), false);
});

test("RescueGroups cannot republish a DACC dog confirmed absent by ShelterManager", () => {
  const update = buildExistingDogUpdate(
    {
      rescuegroups_id: "22745044",
      rescuegroups_org_id: "8883",
      adoptable: true,
      adoption_pending: false,
      availability_status: "available",
      unavailable_reason: null,
    },
    existingDog({
      rescuegroups_org_id: "8883",
      dacc_sheltermanager_confirmed_absent_at: "2026-08-31T12:00:00.000Z",
    })
  );

  assert.equal(update.adoptable, false);
  assert.equal(update.adoption_pending, false);
  assert.equal(update.availability_status, "unavailable");
  assert.match(update.unavailable_reason, /ShelterManager adoptable roster/);
});

test("non-DACC availability and photo updates remain unchanged", () => {
  const incoming = {
    rescuegroups_id: "dog-1",
    rescuegroups_org_id: "6172",
    adoptable: true,
    adoption_pending: false,
    availability_status: "available",
    photo_url: "https://cdn.rescuegroups.org/new-primary.jpg",
    photo_urls: [
      "https://cdn.rescuegroups.org/new-primary.jpg",
      "https://cdn.rescuegroups.org/new-second.jpg",
    ],
  };
  const update = buildExistingDogUpdate(
    incoming,
    existingDog({
      rescuegroups_org_id: "6172",
      dacc_sheltermanager_confirmed_absent_at: "2026-08-31T12:00:00.000Z",
    })
  );

  assert.equal(update.adoptable, true);
  assert.equal(update.availability_status, "available");
  assert.equal(update.photo_url, incoming.photo_url);
  assert.deepEqual(update.photo_urls, incoming.photo_urls);
});

test("all configured RescueGroups source failures reject the sync", async () => {
  const rescues = [rescue("Source A", "1"), rescue("Source B", "2")];
  let unavailableCalls = 0;
  let requestAttempts = 0;

  await assert.rejects(
    syncConfiguredRescues({
      rescues,
      fetchDogs: async (currentRescue) => {
        const { animals } = await fetchOnePageForRescue(currentRescue, 1, {
          fetchImpl: async () => {
            requestAttempts += 1;
            throw new TypeError("fetch failed");
          },
          sleep: async () => {},
          logger: silentLogger,
          maxAttempts: 3,
          retryDelayMs: 0,
        });
        return animals;
      },
      attachShelters: async () => {},
      upsert: async () => ({ inserted: 0, updated: 0 }),
      markUnavailable: async () => {
        unavailableCalls += 1;
      },
      logger: silentLogger,
    }),
    /failed for 2\/2 configured source\(s\): Source A, Source B/
  );

  assert.equal(requestAttempts, 6);
  assert.equal(unavailableCalls, 0);
});

test("a disabled organization is not fetched, upserted, or stale-marked", async () => {
  const calls = { fetch: 0, upsert: 0, stale: 0 };
  const result = await syncConfiguredRescues({
    rescues: [{ ...rescue("Disabled Source", "9242"), enabled: false, disabledReason: "operator kill switch" }],
    fetchDogs: async () => { calls.fetch += 1; return []; },
    attachShelters: async () => {},
    upsert: async () => { calls.upsert += 1; return { inserted: 0, updated: 0, failed: 0 }; },
    markUnavailable: async () => { calls.stale += 1; },
    logger: silentLogger,
  });

  assert.deepEqual(calls, { fetch: 0, upsert: 0, stale: 0 });
  assert.equal(result.totalUpserted, 0);
});

test("a transient RescueGroups fetch failure is retried and can succeed", async () => {
  let attempts = 0;
  const waits = [];

  const result = await fetchOnePageForRescue(rescue("Source A", "1"), 1, {
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError("fetch failed");

      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{ id: "dog-1" }], included: [] }),
      };
    },
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
    },
    logger: silentLogger,
    maxAttempts: 3,
    retryDelayMs: 10,
  });

  assert.equal(attempts, 2);
  assert.deepEqual(waits, [10]);
  assert.deepEqual(result.animals, [{ id: "dog-1" }]);
});

test("an incomplete source refresh never marks that source's dogs unavailable", async () => {
  const rescues = [rescue("Complete Source", "1"), rescue("Failed Source", "2")];
  const unavailableSources = [];

  await assert.rejects(
    syncConfiguredRescues({
      rescues,
      fetchDogs: async (currentRescue) => {
        if (currentRescue.name === "Failed Source") {
          throw new TypeError("fetch failed after an earlier page");
        }
        return [{ rescuegroups_id: "dog-1" }];
      },
      attachShelters: async () => {},
      upsert: async () => ({ inserted: 0, updated: 1 }),
      markUnavailable: async (currentRescue) => {
        unavailableSources.push(currentRescue.name);
      },
      logger: silentLogger,
    }),
    /Failed Source/
  );

  assert.deepEqual(unavailableSources, ["Complete Source"]);
});

test("partial upsert is reported per source and never triggers stale marking", async () => {
  const finished = [];
  let staleCalls = 0;
  let aggregateError;
  try {
    await syncConfiguredRescues({
      rescues: [{ ...rescue("Partial Shelter", "2"), ingestionSourceState: { last_successful_sync_at: "2026-11-24T11:00:00.000Z" } }],
      fetchDogs: async () => [{ rescuegroups_id: "dog-1" }],
      attachShelters: async () => {},
      upsert: async () => ({ inserted: 0, updated: 1, failed: 1 }),
      markUnavailable: async () => { staleCalls += 1; },
      onRunStart: async () => "run-1",
      onRunFinish: async (_source, _runId, outcome) => finished.push(outcome),
      logger: silentLogger,
    });
  } catch (error) {
    aggregateError = error;
  }
  assert.match(aggregateError.message, /Partial Shelter/);
  assert.equal(aggregateError.sourceOutcomes[0].status, "partial");
  assert.equal(aggregateError.sourceOutcomes[0].last_successful_sync_at, "2026-11-24T11:00:00.000Z");
  assert.equal(aggregateError.sourceOutcomes[0].updated_count, 1);
  assert.equal(staleCalls, 0);
  assert.equal(finished[0].error.partial, true);
  assert.equal(finished[0].error.upsertResult.failed, 1);
});

test("source error summaries use safe categories without echoing raw response content", () => {
  assert.equal(safeSourceErrorCategory(Object.assign(new Error("do not log this body"), { status: 503 })), "upstream_http_503");
  assert.equal(safeSourceErrorCategory(Object.assign(new Error("response missing"), { retryableResponse: true })), "incomplete_upstream_response");
  assert.equal(safeSourceErrorCategory(new TypeError("network failed")), "network_failure");
});

test("private source-health artifact contains only sanitized aggregate source data and provenance", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sync-health-test-"));
  try {
    const artifactPath = path.join(root, "sync-status.json");
    await writeSyncHealthArtifact({
      sourceOutcomes: [{
        source: "Safe Shelter",
        enabled: true,
        status: "failed",
        last_successful_sync_at: "2026-11-24T11:00:00.000Z",
        fetched_count: 0,
        inserted_count: 0,
        updated_count: 0,
        failed_count: 1,
        error_category: "incomplete_upstream_response",
      }],
      hashFieldChanges: { description: { representation_only: 3, prompt_ineffective: 0, potentially_material: 2 } },
      runId: "42",
      attempt: "2",
      repository: "owner/repo",
      headSha: "abc123",
      artifactPath,
      summaryPath: null,
    });
    const text = await fs.readFile(artifactPath, "utf8");
    const artifact = JSON.parse(text);
    assert.equal(artifact.run_id, "42");
    assert.equal(artifact.run_attempt, 2);
    assert.equal(artifact.sources[0].error_category, "incomplete_upstream_response");
    assert.match(text, /potentially_material/);
    assert.doesNotMatch(text, /dog_id|description text|api.?key|response body/i);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("unverified empty refreshes remain partial and preserve the last successful timestamp", async () => {
  const lastSuccessfulAt = "2026-11-24T11:00:00.000Z";
  const source = {
    ...rescue("Empty source", "8099"),
    ingestionSourceState: { last_successful_sync_at: lastSuccessfulAt },
  };
  const result = await syncConfiguredRescues({
    rescues: [source],
    fetchDogs: async () => ({
      roster: {
        count: 0,
        complete: true,
        staleMarkingAllowed: false,
        quarantineReason: "Zero-result roster is not explicitly verified as legitimate",
        authoritativeIds: new Set(),
      },
      dogs: [],
    }),
    attachShelters: async () => {},
    upsert: async (dogs) => {
      assert.deepEqual(dogs, []);
      return { inserted: 0, updated: 0, failed: 0 };
    },
    markUnavailable: async () => assert.fail("an unverified empty roster cannot mark dogs stale"),
    logger: silentLogger,
  });
  assert.equal(result.sourceOutcomes[0].status, "partial");
  assert.equal(result.sourceOutcomes[0].error_category, "unverified_empty_roster");
  assert.equal(result.sourceOutcomes[0].last_successful_sync_at, lastSuccessfulAt);
});

test("successful source refreshes still upsert and run availability checks", async () => {
  const rescues = [rescue("Source A", "1"), rescue("Source B", "2")];
  const attachedIds = [];
  const unavailableChecks = [];

  const result = await syncConfiguredRescues({
    rescues,
    fetchDogs: async (currentRescue) => [
      { rescuegroups_id: `dog-${currentRescue.rescueGroupsOrgId}` },
    ],
    attachShelters: async (dogs) => {
      attachedIds.push(dogs[0].rescuegroups_id);
    },
    upsert: async () => ({ inserted: 0, updated: 1 }),
    markUnavailable: async (currentRescue, seenIds) => {
      unavailableChecks.push([currentRescue.name, seenIds]);
    },
    logger: silentLogger,
  });

  assert.equal(result.totalUpserted, 2);
  assert.deepEqual(attachedIds, ["dog-1", "dog-2"]);
  assert.deepEqual(unavailableChecks, [
    ["Source A", ["dog-1"]],
    ["Source B", ["dog-2"]],
  ]);
});

// sync-rescuegroups-dogs.cjs

const fs = require("node:fs/promises");
const { createHash } = require("node:crypto");

console.log("SYNC FILE STARTED");

require("dotenv").config({ path: ".env.local" });

const { createClient } = require("@supabase/supabase-js");
const { RESCUES } = require("./rescuegroups-rescues.cjs");
const { PILOT_MARKER, pilotGrant, screenPilot } = require("./scripts/rescuegroups-pilot-policy.cjs");
const { fingerprint: rosterFingerprint } = require("./scripts/rosterFingerprint.cjs");
const STAGED_OBSERVATION_MARKER = "Controlled multistate pilot: observing rosters without dog writes";
const PRIVATE_OBSERVATION_MIN_INTERVAL_MS = 12 * 60 * 60 * 1000;
const PRIVATE_OBSERVATION_API_MAX_ATTEMPTS = 1;
const {
  fetchCompleteRescueGroupsRoster,
  planStaleDogs,
  reconcileCompleteRoster,
} = require("./scripts/rescuegroups-roster.cjs");
const {
  DACC_ADOPT_URL,
  DACC_RESCUEGROUPS_ORG_ID,
  DACC_WEBSITE,
  attachShelterIdsToDogs,
} = require("./scripts/rescuegroups-shelter-utils.cjs");
const {
  resolveDogAvailability,
} = require("./scripts/dog-availability.cjs");
const {
  resolveRescueGroupsAdoptionUrl,
  resolveRescueGroupsOrganizationUrl,
} = require("./scripts/rescuegroups-adoption-urls.cjs");
const {
  HASHED_FIELDS,
  classifyHashedFieldChanges,
  computeSourceContentHash,
  computeTextContentHash,
  mergeHashedSnapshot,
} = require("./scripts/dog-enrichment-hash.cjs");
const {
  LOCATION_FIELDS,
  preserveSourceLocationOnIncomplete,
  resolveAnimalLocation,
} = require("./scripts/rescuegroups-location.cjs");

const SUPABASE_URL = process.env.VITE_SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const RESCUEGROUPS_API_KEY = process.env.RESCUEGROUPS_API_KEY;

const RESCUEGROUPS_API_URL =
  "https://api.rescuegroups.org/v5/public/animals/search/available/dogs";

const API_TIMEOUT_MS = 30000;
const API_MAX_ATTEMPTS = 3;
const API_RETRY_DELAY_MS = 1000;
const PAGE_LIMIT = 100;
const MAX_PAGES = 5;
const DACC_SHELTERMANAGER_UNAVAILABLE_REASON =
  "No longer present in the current DACC ShelterManager adoptable roster";

const SPARSE_SOURCE_FIELDS = [
  "breed",
  "age_text",
  "age_years",
  "gender",
  "size",
  "shelter_website",
  "placement_city",
  "source_updated_at",
  "photo_url",
  "photo_urls",
];

let supabase;

function validateEnvironment() {
  if (!SUPABASE_URL) {
    throw new Error("Missing VITE_SUPABASE_URL in .env.local");
  }

  if (!SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Missing SUPABASE_SERVICE_ROLE_KEY in .env.local");
  }

  if (!RESCUEGROUPS_API_KEY) {
    throw new Error("Missing RESCUEGROUPS_API_KEY in .env.local");
  }
}

function cleanText(value) {
  if (!value) return null;

  return String(value)
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeSize(value) {
  if (!value) return null;

  const text = String(value).toLowerCase();

  if (text.includes("small")) return "Small";
  if (text.includes("medium")) return "Medium";
  if (text.includes("extra") || text.includes("x-large") || text.includes("xlarge")) {
    return "Extra Large";
  }
  if (text.includes("large")) return "Large";

  return null;
}

function normalizeEnergyLevel(value) {
  if (!value) return null;

  const text = String(value).trim().toLowerCase();

  if (text === "high") return "High";
  if (text === "low") return "Low";
  if (text === "medium" || text === "moderate") return "Moderate";

  return null;
}

function normalizeActivityLevel(value) {
  const text = String(value || "").trim().toLowerCase();
  const allowedValues = {
    "slightly active": "Slightly Active",
    "moderately active": "Moderately Active",
    "highly active": "Highly Active",
  };

  return allowedValues[text] || null;
}

function normalizeGroomingLevel(value) {
  const text = String(value || "").trim().toLowerCase();
  const allowedValues = {
    "not required": "low",
    none: "low",
    low: "low",
    moderate: "moderate",
    medium: "moderate",
    high: "high",
  };

  return allowedValues[text] || null;
}

function normalizeSheddingLevel(value) {
  const text = String(value || "").trim().toLowerCase();
  const allowedValues = {
    none: "minimal",
    minimal: "minimal",
    low: "minimal",
    moderate: "moderate",
    medium: "moderate",
    high: "heavy",
    heavy: "heavy",
  };

  return allowedValues[text] || null;
}

function normalizeBarkingLevel(value) {
  const text = String(value || "").trim().toLowerCase();
  const allowedValues = {
    quiet: "Quiet",
    low: "Quiet",
    some: "Some",
    moderate: "Some",
  };

  return allowedValues[text] || null;
}

function getRelationshipData(animal, relationshipName) {
  return animal?.relationships?.[relationshipName]?.data || null;
}

function getRelationshipId(animal, relationshipName) {
  const data = getRelationshipData(animal, relationshipName);

  if (Array.isArray(data)) {
    return data[0]?.id || null;
  }

  return data?.id || null;
}

function clean(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text || null;
}

function findIncludedResource(included, type, id) {
  if (!Array.isArray(included) || !id) return null;

  return (
    included.find(
      (item) => item.type === type && String(item.id) === String(id)
    ) || null
  );
}

function getOrgForAnimal(animal, included) {
  const orgId =
    getRelationshipId(animal, "orgs") ||
    getRelationshipId(animal, "org") ||
    getRelationshipId(animal, "organization");

  if (!orgId) return null;

  return (
    findIncludedResource(included, "orgs", orgId) ||
    findIncludedResource(included, "organizations", orgId) ||
    null
  );
}

function getStatusForAnimal(animal, included) {
  const statusId =
    getRelationshipId(animal, "statuses") ||
    getRelationshipId(animal, "status");

  if (!statusId) return null;

  return (
    findIncludedResource(included, "statuses", statusId) ||
    findIncludedResource(included, "status", statusId) ||
    null
  );
}

function getPicturesForAnimal(animal, included) {
  const pictureRefs =
    getRelationshipData(animal, "pictures") ||
    getRelationshipData(animal, "picture") ||
    getRelationshipData(animal, "photos") ||
    getRelationshipData(animal, "images") ||
    [];

  const refs = Array.isArray(pictureRefs) ? pictureRefs : [pictureRefs];

  return refs
    .map((ref, relationshipIndex) => {
      const picture =
        findIncludedResource(included, "pictures", ref?.id) ||
        findIncludedResource(included, "photos", ref?.id) ||
        null;

      return picture ? { picture, relationshipIndex } : null;
    })
    .filter(Boolean)
    .sort((a, b) => {
      const aOrder = hasSourceValue(a.picture?.attributes || {}, "order")
        ? Number(a.picture.attributes.order)
        : Number.NaN;
      const bOrder = hasSourceValue(b.picture?.attributes || {}, "order")
        ? Number(b.picture.attributes.order)
        : Number.NaN;
      const safeAOrder = Number.isFinite(aOrder) ? aOrder : a.relationshipIndex + 1;
      const safeBOrder = Number.isFinite(bOrder) ? bOrder : b.relationshipIndex + 1;
      return safeAOrder - safeBOrder || a.relationshipIndex - b.relationshipIndex;
    })
    .map(({ picture }) => picture);
}

function getPictureUrl(picture) {
  const attrs = picture?.attributes || {};

  return (
    clean(attrs.urlSecureFullsize) ||
    clean(attrs.urlFullsize) ||
    clean(attrs.urlSecureLarge) ||
    clean(attrs.urlLarge) ||
    clean(attrs.large?.url || attrs.large) ||
    clean(attrs.original?.url || attrs.original) ||
    clean(attrs.medium?.url || attrs.medium) ||
    clean(attrs.small?.url || attrs.small) ||
    clean(attrs.url)
  );
}

function getPhotoUrls(animal, included) {
  const urls = getPicturesForAnimal(animal, included)
    .map(getPictureUrl)
    .filter(Boolean);

  if (urls.length === 0) {
    const fallbackUrl =
      clean(animal?.attributes?.pictureUrl) ||
      clean(animal?.attributes?.imageUrl) ||
      clean(animal?.attributes?.photoUrl) ||
      clean(animal?.attributes?.pictureThumbnailUrl);

    if (fallbackUrl) urls.push(fallbackUrl);
  }

  return [...new Set(urls)];
}

function hasSourceValue(attrs, key) {
  if (!Object.prototype.hasOwnProperty.call(attrs, key)) return false;
  const value = attrs[key];
  if (value === null || value === undefined) return false;
  if (typeof value === "string" && value.trim() === "") return false;
  if (Array.isArray(value) && value.length === 0) return false;
  return true;
}

function normalizeQualities(value) {
  const values = Array.isArray(value) ? value : String(value).split(/[,;|]/);
  const cleaned = values.map(clean).filter(Boolean);
  return [...new Set(cleaned)];
}

function addSourceField(
  row,
  attrs,
  apiField,
  databaseField,
  normalize = (value) => value
) {
  if (!hasSourceValue(attrs, apiField)) return;
  const value = normalize(attrs[apiField]);
  if (value === null || value === undefined) return;
  if (typeof value === "string" && value.trim() === "") return;
  if (Array.isArray(value) && value.length === 0) return;
  row[databaseField] = value;
}

function getAdoptionUrl(animal, orgOrId) {
  const attrs = animal?.attributes || {};
  const orgId = typeof orgOrId === "object" ? orgOrId?.id : orgOrId;
  const orgAttrs = typeof orgOrId === "object" ? orgOrId?.attributes || {} : {};
  return resolveRescueGroupsAdoptionUrl({
    orgId,
    candidates: [
      attrs.url,
      attrs.webpageUrl,
      attrs.animalUrl,
      attrs.adoptionUrl,
      attrs.link,
      orgAttrs.adoptionUrl,
      orgAttrs.url,
      orgAttrs.website,
    ],
  });
}

function getPublicListingUrl(animal, org) {
  const orgId = org?.id || org;
  if (String(orgId || "") === DACC_RESCUEGROUPS_ORG_ID) {
    return DACC_ADOPT_URL;
  }

  return getAdoptionUrl(animal, org);
}

function getBreed(attrs) {
  return (
    attrs.breedString ||
    attrs.breedPrimary ||
    attrs.primaryBreed ||
    attrs.breed ||
    attrs.breeds ||
    null
  );
}

function getAgeText(attrs) {
  return attrs.ageString || attrs.ageGroup || attrs.age || null;
}

function parseAgeYearsFromText(ageText) {
  const text = String(ageText || "").toLowerCase().trim();
  if (!text) return null;

  // Unit-aware: a bare digit in age text (e.g. "9 Months") must never be
  // read as whole years. Each unit is matched explicitly and converted.
  const yearMatch = text.match(/(\d+(?:\.\d+)?)\s*year/);
  const monthMatch = text.match(/(\d+(?:\.\d+)?)\s*month/);
  const weekMatch = text.match(/(\d+(?:\.\d+)?)\s*week/);
  const dayMatch = text.match(/(\d+(?:\.\d+)?)\s*day/);

  if (yearMatch || monthMatch || weekMatch || dayMatch) {
    const years = Number(yearMatch?.[1] || 0);
    const months = Number(monthMatch?.[1] || 0);
    const weeks = Number(weekMatch?.[1] || 0);
    const days = Number(dayMatch?.[1] || 0);
    return Math.round((years + months / 12 + weeks / 52 + days / 365) * 100) / 100;
  }

  if (text.includes("baby") || text.includes("puppy")) return 0;
  if (text.includes("young")) return 1;
  if (text.includes("adult")) return 3;
  if (text.includes("senior")) return 8;

  return null;
}

function getAgeYears(attrs) {
  // Prefer a unit-aware parse of the human-readable age text: RescueGroups'
  // structured ageYears attribute has been observed stale/wrong even when
  // present (e.g. reporting 0 for a dog whose age text says "2 Years 3
  // Months"), so it is only used when the text can't be parsed at all.
  const parsed = parseAgeYearsFromText(getAgeText(attrs));
  if (parsed !== null) return parsed;

  if (typeof attrs.ageYears === "number" && Number.isFinite(attrs.ageYears)) {
    return attrs.ageYears;
  }

  return null;
}

function normalizeName(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]/g, "");
}

function rescueNameMatches(apiOrgName, targetRescueName) {
  if (!apiOrgName || !targetRescueName) return false;

  const apiName = normalizeName(apiOrgName);
  const targetName = normalizeName(targetRescueName);

  return apiName.includes(targetName) || targetName.includes(apiName);
}

function hasText(value) {
  return String(value || "").trim().length > 0;
}

function hasMeaningfulSourceValue(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === "string" && value.trim() === "") return false;
  if (Array.isArray(value) && value.length === 0) return false;
  return true;
}

function applySourceDescriptionProvenance(updateRow, existingDog) {
  const incomingDescription = updateRow.description;
  const incomingHash = computeTextContentHash(incomingDescription);

  // A sparse source response must not erase either the biography or the last
  // usable source-provenance checkpoint.
  if (!incomingHash) {
    delete updateRow.description;
    delete updateRow.source_description_hash;
    delete updateRow.source_description_conflict;
    return updateRow;
  }

  const storedHash = computeTextContentHash(existingDog?.description);
  const previousSourceHash = existingDog?.source_description_hash || null;
  const safeToReplace =
    !storedHash ||
    storedHash === incomingHash ||
    (previousSourceHash !== null && storedHash === previousSourceHash);

  updateRow.source_description_hash = incomingHash;
  updateRow.source_description_conflict = !safeToReplace && storedHash !== incomingHash;

  if (!safeToReplace) {
    delete updateRow.description;
  }

  return updateRow;
}

function rescueMatchesDog(dog, rescue) {
  if (rescue.rescueGroupsOrgId) {
    return String(dog.rescuegroups_org_id || "") === String(rescue.rescueGroupsOrgId);
  }

  return rescueNameMatches(dog.shelter_name, rescue.name);
}

function mapAnimalToDogRow(animal, included, rescue, options = {}) {
  const attrs = animal.attributes || {};
  const org = getOrgForAnimal(animal, included);
  const orgAttrs = org?.attributes || {};

  const externalId = String(animal.id);
  const orgId = org
    ? String(org.id)
    : rescue.rescueGroupsOrgId
      ? String(rescue.rescueGroupsOrgId)
      : null;

  const name = attrs.name || "Unnamed Dog";
  const description =
    cleanText(attrs.descriptionText) ||
    cleanText(attrs.descriptionHtml) ||
    cleanText(attrs.description);
  const adoptionUrl = getPublicListingUrl(animal, org || orgId);
  const organizationUrlCandidates = [orgAttrs.url, orgAttrs.website];
  const hasOrganizationUrlValue = organizationUrlCandidates.some(hasText);
  const organizationUrl =
    String(orgId || "") === DACC_RESCUEGROUPS_ORG_ID
      ? DACC_WEBSITE
      : resolveRescueGroupsOrganizationUrl({
          orgId,
          candidates: organizationUrlCandidates,
        });
  const photoUrls = getPhotoUrls(animal, included);
  const photoUrl = photoUrls[0] || null;
  const now = new Date().toISOString();
  const sourceLocation = resolveAnimalLocation(animal, included, {
    checkedAt: now,
    relationshipRequested: options.locationRelationshipRequested === true,
  });

  // placement_* remains the legacy publication/display location. Do not
  // replace it with an animal relationship whose adoption/foster semantics
  // RescueGroups does not document, and do not invent an organization city as
  // the dog's city. Existing rows preserve their legacy display fields below;
  // new rows retain only the configured organization state needed by current
  // publication controls until a display-location policy is separately proven.
  const state = String(rescue.state || orgAttrs.state || "").trim().toUpperCase() || null;

  const status = getStatusForAnimal(animal, included);
  const statusText = [status?.attributes?.name, status?.attributes?.description]
    .filter(Boolean)
    .join(" ");
  const availability = resolveDogAvailability({
    dog: { name, description },
    isAdoptionPending: attrs.isAdoptionPending,
    isCourtesyListing: attrs.isCourtesyListing,
    sourceStatus: statusText,
  });

  const row = {
    source: "rescuegroups",
    external_id: externalId,
    ingestion_source_id: rescue.ingestionSourceId || null,
    ingestion_sources: rescue.ingestionSourceState || null,

    rescuegroups_id: externalId,
    rescuegroups_org_id: orgId,

    name,
    breed: getBreed(attrs),
    age_text: getAgeText(attrs),
    age_years: getAgeYears(attrs),
    gender: attrs.sex || attrs.gender || null,

    size: normalizeSize(attrs.sizeGroup || attrs.sizeCurrent || attrs.size),
    description,

    photo_url: photoUrl,
    photo_urls: photoUrls,
    tracker_image_url: clean(attrs.trackerimageUrl || attrs.trackerImageUrl),

    adoptable: availability.adoptable,
    adoption_pending: availability.adoptionPending,
    urgency_level: availability.urgencyLevel,

    source_url: adoptionUrl,
    adoption_url: adoptionUrl,

    shelter_name: orgAttrs.name || rescue.name,
    shelter_website: organizationUrl,
    _shelterWebsiteStatus: organizationUrl
      ? "resolved"
      : hasOrganizationUrlValue
        ? "invalid"
        : "missing",
    shelter_id: rescue.supabaseShelterId,

    placement_type: "Shelter",
    placement_city: null,
    placement_state: state,
    placement_location: state,

    availability_status: availability.availabilityStatus,
    unavailable_reason: availability.unavailableReason,

    imported_status: "visible",

    source_updated_at: attrs.updatedDate
      ? new Date(attrs.updatedDate).toISOString()
      : null,

    last_checked_at: now,
    last_seen_at: now,

    ...sourceLocation.values,
    _sourceLocationStatus: sourceLocation.status,
  };

  addSourceField(row, attrs, "isDogsOk", "good_with_dogs");
  addSourceField(row, attrs, "isCatsOk", "good_with_cats");
  addSourceField(row, attrs, "isKidsOk", "good_with_kids");
  addSourceField(row, attrs, "isHousetrained", "potty_trained");
  addSourceField(row, attrs, "energyLevel", "energy_level", normalizeEnergyLevel);
  addSourceField(row, attrs, "activityLevel", "activity_level", normalizeActivityLevel);
  addSourceField(row, attrs, "groomingNeeds", "grooming_level", normalizeGroomingLevel);
  addSourceField(row, attrs, "sheddingLevel", "shedding_level", normalizeSheddingLevel);
  addSourceField(row, attrs, "vocalLevel", "barking_level", normalizeBarkingLevel);
  addSourceField(row, attrs, "qualities", "qualities", normalizeQualities);
  addSourceField(row, attrs, "exerciseNeeds", "exercise_needs", clean);
  addSourceField(row, attrs, "obedienceTraining", "obedience_training", clean);
  addSourceField(row, attrs, "ownerExperience", "owner_experience", clean);
  addSourceField(row, attrs, "isYardRequired", "yard_required");
  addSourceField(row, attrs, "fenceNeeds", "fence_needs", clean);
  addSourceField(row, attrs, "adultSexesOk", "adult_sexes_ok", clean);
  addSourceField(row, attrs, "newPeopleReaction", "new_people_reaction", clean);

  return row;
}

function buildExistingDogUpdate(dog, existingDog) {
  const updateRow = { ...dog };
  const shelterWebsiteStatus = updateRow._shelterWebsiteStatus;
  delete updateRow._shelterWebsiteStatus;

  // Existing display placement is intentionally not rewritten as part of the
  // source-geography migration. The new source_location_* fields carry the
  // explicit RescueGroups provenance instead.
  delete updateRow.placement_city;
  delete updateRow.placement_state;
  delete updateRow.placement_location;

  if (updateRow._sourceLocationStatus === "incomplete") {
    preserveSourceLocationOnIncomplete(updateRow);
  }
  delete updateRow._sourceLocationStatus;

  for (const field of SPARSE_SOURCE_FIELDS) {
    if (field === "shelter_website" && shelterWebsiteStatus === "invalid") {
      continue;
    }
    if (!hasMeaningfulSourceValue(updateRow[field])) {
      delete updateRow[field];
    }
  }

  if (updateRow.energy_level === null || updateRow.energy_level === undefined) {
    delete updateRow.energy_level;
  }
  delete updateRow.urgency_level;
  delete updateRow.imported_status;

  if (
    String(dog.rescuegroups_org_id || existingDog.rescuegroups_org_id || "") ===
      DACC_RESCUEGROUPS_ORG_ID
  ) {
    // DACC description provenance is maintained by the ShelterManager recovery
    // pipeline. RescueGroups must not replace that authoritative recovered bio.
    if (hasText(existingDog.description)) delete updateRow.description;
    delete updateRow.source_description_hash;
    delete updateRow.source_description_conflict;
  } else {
    applySourceDescriptionProvenance(updateRow, existingDog);
  }

  if (!updateRow.shelter_id) {
    delete updateRow.shelter_id;
  }

  // ShelterManager is the current-availability authority for DACC. Once two
  // valid ShelterManager rosters have confirmed an exact shelter code absent,
  // the upstream RescueGroups feed must not republish that row on its next
  // sync. The DACC reconciliation pass clears the confirmed-absent timestamp
  // and restores availability only after the exact code reappears there.
  if (
    String(dog.rescuegroups_org_id || existingDog.rescuegroups_org_id || "") ===
      DACC_RESCUEGROUPS_ORG_ID &&
    existingDog.dacc_sheltermanager_confirmed_absent_at
  ) {
    updateRow.adoptable = false;
    updateRow.adoption_pending = false;
    updateRow.availability_status = "unavailable";
    updateRow.unavailable_reason = DACC_SHELTERMANAGER_UNAVAILABLE_REASON;
  }

  updateRow.source_content_hash = computeSourceContentHash(
    mergeHashedSnapshot(existingDog, updateRow)
  );

  return updateRow;
}

async function fetchWithTimeout(url, options, timeoutMs, fetchImpl = fetch) {
  const controller = new AbortController();

  const timeout = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    return await fetchImpl(url, {
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function describeError(error) {
  const details = [error?.message || String(error)];
  const causeCode = error?.cause?.code;
  const causeMessage = error?.cause?.message;

  if (causeCode) details.push(causeCode);
  if (causeMessage && causeMessage !== error?.message) details.push(causeMessage);

  return [...new Set(details)].join("; ");
}

function safeSourceErrorCategory(error) {
  if (/authorization|organization_eligibility|pilot_rights|pilot_policy/.test(error?.message || "")) return "authorization_unverified";
  if (/request_budget|page_limit|probe_budget/.test(error?.message || "")) return "request_budget_exceeded";
  if (error?.status) return `upstream_http_${Number(error.status)}`;
  if (error?.retryableResponse) return "incomplete_upstream_response";
  if (error?.name === "AbortError") return "upstream_timeout";
  if (error instanceof TypeError) return "network_failure";
  if (/Supabase|database|upsert|lookup/i.test(String(error?.message || ""))) return "database_or_reconciliation_failure";
  return "source_refresh_failure";
}

function isRetryableRescueGroupsError(error) {
  if (error?.name === "AbortError" || error instanceof TypeError) return true;
  return error?.status === 408 || error?.status === 429 || error?.status >= 500;
}

function buildRequestBody(rescue) {
  const orgFilter = rescue.rescueGroupsOrgId
    ? {
        fieldName: "orgs.id",
        operation: "equals",
        criteria: String(rescue.rescueGroupsOrgId),
      }
    : {
        fieldName: "orgs.name",
        operation: "contains",
        criteria: rescue.name,
      };

  return {
    data: {
      filters: [orgFilter],
      sort: [
        {
          fieldName: "animals.updatedDate",
          direction: "desc",
        },
      ],
      fields: {
        animals: [
          "name",
          "descriptionText",
          "descriptionHtml",
          "description",
          "breedString",
          "breedPrimary",
          "primaryBreed",
          "breed",
          "breeds",
          "sizeGroup",
          "sizeCurrent",
          "size",
          "sex",
          "gender",
          "ageString",
          "ageGroup",
          "age",
          "ageYears",
          "url",
          "webpageUrl",
          "animalUrl",
          "adoptionUrl",
          "link",
          "updatedDate",
          "isDogsOk",
          "isCatsOk",
          "isKidsOk",
          "adultSexesOk",
          "isHousetrained",
          "activityLevel",
          "energyLevel",
          "exerciseNeeds",
          "obedienceTraining",
          "groomingNeeds",
          "sheddingLevel",
          "vocalLevel",
          "ownerExperience",
          "isYardRequired",
          "fenceNeeds",
          "newPeopleReaction",
          "qualities",
          "pictureCount",
          "isAdoptionPending",
          "isCourtesyListing",
          "pictureUrl",
          "imageUrl",
          "photoUrl",
          "pictureThumbnailUrl",
          "trackerimageUrl",
        ],
        pictures: [
          "urlSecureFullsize",
          "urlFullsize",
          "urlSecureLarge",
          "urlLarge",
          "large",
          "original",
          "medium",
          "small",
          "order",
          "url",
        ],
        orgs: ["name", "city", "state", "url", "website", "adoptionUrl"],
        locations: observationOnly(rescue) || rescue.disabledReason === PILOT_MARKER ? ["state"] : LOCATION_FIELDS,
        statuses: ["name", "description"],
      },
      include: ["pictures", "orgs", "statuses", "locations"],
    },
  };
}

async function fetchOnePageForRescue(rescue, pageNumber, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const sleep = options.sleep || delay;
  const logger = options.logger || console;
  const maxAttempts = options.maxAttempts || API_MAX_ATTEMPTS;
  const retryDelayMs = options.retryDelayMs ?? API_RETRY_DELAY_MS;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    logger.log(
      `Calling RescueGroups API page ${pageNumber} (attempt ${attempt}/${maxAttempts})...`
    );

    try {
      const response = await fetchWithTimeout(
        RESCUEGROUPS_API_URL,
        {
          method: "POST",
          headers: {
            Authorization: RESCUEGROUPS_API_KEY,
            "Content-Type": "application/vnd.api+json",
          },
          body: JSON.stringify(buildRequestBody(rescue, pageNumber)),
        },
        API_TIMEOUT_MS,
        fetchImpl
      );

      logger.log(`RescueGroups response status: ${response.status}`);

      if (!response.ok) {
        const errorText = await response.text();
        const apiError = new Error(
          `RescueGroups API error for ${rescue.name}: ${response.status} ${errorText.slice(0, 500)}`
        );
        apiError.status = response.status;
        throw apiError;
      }

      const json = await response.json();

      const animals = Array.isArray(json.data) ? json.data : [];
      const included = Array.isArray(json.included) ? json.included : [];

      return { animals, included };
    } catch (error) {
      const canRetry =
        attempt < maxAttempts && isRetryableRescueGroupsError(error);

      if (!canRetry) throw error;

      const waitMs = retryDelayMs * attempt;
      logger.warn(
        `RescueGroups request failed for ${rescue.name} on attempt ${attempt}/${maxAttempts}: ${describeError(error)}. Retrying in ${waitMs}ms.`
      );
      await sleep(waitMs);
    }
  }

  throw new Error(`RescueGroups request attempts exhausted for ${rescue.name}.`);
}

function getDogPublicationFilterReason(dog) {
  if (!dog?.rescuegroups_id || !dog?.external_id) return "missing authoritative animal ID";
  if (!dog?.name || /^unnamed dog$/i.test(dog.name.trim())) return "missing name";
  const normalizedName = dog.name.trim().replace(/[!?.]+$/g, "").trim();
  if (/^(?:application|pre-approval|get pre-approved|fosters? needed|more dogs? soon)$/i.test(normalizedName)) {
    return "placeholder-like name";
  }
  if (!dog.photo_url) return "missing photo";
  if (dog.adoptable !== true) return "source data is not adoptable";
  if (dog.adoption_pending === true) return "adoption pending";
  if (!["available", "active", "unknown"].includes(String(dog.availability_status || "").toLowerCase())) {
    return `availability status is ${dog.availability_status || "missing"}`;
  }
  return null;
}

function applyPublicationFilterToExistingUpdate(updateRow, reason) {
  if (!reason) return updateRow;
  return {
    ...updateRow,
    adoptable: false,
    adoption_pending: false,
    availability_status: "unavailable",
    unavailable_reason: `Publication filter: ${reason}`,
  };
}

function observationOnly(rescue) {
  return rescue.publicationEligible === false || rescue.ingestionSourceState?.publication_eligible === false;
}

function privateObservationDeferral(rescue, now = Date.now()) {
  if (!observationOnly(rescue) || rescue.disabledReason !== STAGED_OBSERVATION_MARKER) return null;
  const last = rescue.ingestionSourceState?.last_successful_sync_at;
  if (!last) return rescue.ingestionSourceState?.last_sync_status === "success"
    ? { status: "unverified", error_category: "private_observation_previous_time_unverified" }
    : null; // The first complete private observation has no prior interval.
  const finishedAt = Date.parse(String(last));
  if (!Number.isFinite(finishedAt) || finishedAt > now) {
    return { status: "unverified", error_category: "private_observation_previous_time_unverified" };
  }
  const deferredUntil = finishedAt + PRIVATE_OBSERVATION_MIN_INTERVAL_MS;
  return now < deferredUntil
    ? { status: "deferred", error_category: "private_observation_interval_pending", deferred_until: new Date(deferredUntil).toISOString() }
    : null;
}

async function fetchDogsForRescue(rescue, fetchRoster = fetchCompleteRescueGroupsRoster) {
  console.log("");
  console.log(`Fetching dogs for: ${rescue.name}`);

  const roster = await fetchRoster({
    apiUrl: RESCUEGROUPS_API_URL,
    apiKey: RESCUEGROUPS_API_KEY,
    orgId: rescue.rescueGroupsOrgId,
    buildRequestBody: () => buildRequestBody(rescue),
    pageLimit: PAGE_LIMIT,
    maxPages: MAX_PAGES,
    timeoutMs: API_TIMEOUT_MS,
    allowVerifiedEmptyRoster: rescue.allowVerifiedEmptyRoster === true,
    maxAttempts: observationOnly(rescue) ? PRIVATE_OBSERVATION_API_MAX_ATTEMPTS : API_MAX_ATTEMPTS,
  });

  const { getRescueGroupsPublicationIneligibilityReason, isBlockedRescueGroupsAnimalId } = await import(
    "./src/lib/dogVisibility.js"
  );
  const allMappedDogs = roster.animals
    .filter((animal) => !isBlockedRescueGroupsAnimalId(animal.id))
    .map((animal) => mapAnimalToDogRow(animal, roster.included, rescue, {
      locationRelationshipRequested: true,
    }))
    .filter((dog) => rescueMatchesDog(dog, rescue))
    .map((dog) => ({
      ...dog,
      _publicationFilterReason:
        getDogPublicationFilterReason(dog) ||
        getRescueGroupsPublicationIneligibilityReason(dog),
    }));

  console.log(
    `Mapped authoritative roster dogs for ${rescue.name}: ${allMappedDogs.length}`
  );

  if (allMappedDogs.length > 0 && !observationOnly(rescue) && rescue.disabledReason !== PILOT_MARKER) {
    console.log(
      "Dogs found:",
      allMappedDogs.map((dog) => dog.name).join(", ")
    );
  }

  return { roster, dogs: allMappedDogs };
}

async function upsertDogs(dogs, pilotSourceId = null) {
  if (dogs.length === 0) {
    console.log("No dogs to insert/update.");
    return { inserted: 0, updated: 0, filtered: 0, failed: 0 };
  }

  console.log(`Inserting/updating ${dogs.length} dogs in Supabase...`);

  // Includes every HASHED_FIELDS column (not just the ones this script writes)
  // so source_content_hash can be computed from the true final row state via
  // mergeHashedSnapshot below, not a partial view of it.
  const existingDogSelect = `
    id,
    ${pilotSourceId ? "ingestion_source_id," : ""}
    rescuegroups_id,
    rescuegroups_org_id,
    external_id,
    adoptable,
    availability_status,
    unavailable_reason,
    dacc_sheltermanager_confirmed_absent_at,
    source_description_hash,
    source_description_conflict,
    ${HASHED_FIELDS.join(", ")}
  `;

  const rescueGroupsIds = dogs.map((dog) => dog.rescuegroups_id);
  const { data: existingDogs, error: findError } = await supabase
    .from("dogs")
    .select(existingDogSelect)
    .in("rescuegroups_id", rescueGroupsIds);

  if (findError) {
    throw new Error(`Supabase existing dog lookup error: ${findError.message}`);
  }

  const { data: existingByExternalId, error: externalIdFindError } = await supabase
    .from("dogs")
    .select(existingDogSelect)
    .eq("source", "rescuegroups")
    .in("external_id", rescueGroupsIds);

  if (externalIdFindError) {
    throw new Error(
      `Supabase existing dog external_id lookup error: ${externalIdFindError.message}`
    );
  }

  if (pilotSourceId && [...existingDogs, ...existingByExternalId].some(row =>
      row.ingestion_source_id !== pilotSourceId)) throw Error("pilot_identity_conflict");

  const existingByRescueGroupsId = new Map(
    (existingDogs || []).map((dog) => [String(dog.rescuegroups_id), dog])
  );

  for (const dog of existingByExternalId || []) {
    if (dog.external_id && !existingByRescueGroupsId.has(String(dog.external_id))) {
      existingByRescueGroupsId.set(String(dog.external_id), dog);
    }
  }

  let inserted = 0;
  let updated = 0;
  let filtered = 0;
  let failed = 0;
  const hashFieldChanges = {};

  for (const dog of dogs) {
    const existingDog = existingByRescueGroupsId.get(String(dog.rescuegroups_id));
    const publicationFilterReason = dog._publicationFilterReason || null;
    const cleanDog = { ...dog };
    delete cleanDog._publicationFilterReason;
    delete cleanDog.ingestion_sources;

    try {
      if (existingDog) {
        // Computed from the row as it will actually end up after sparse source
        // values and preserved fields are omitted, so a dropped value never
        // causes a false "content changed" signal downstream.
        const updateRow = applyPublicationFilterToExistingUpdate(
          pilotSourceId && publicationFilterReason ? {} : buildExistingDogUpdate(cleanDog, existingDog),
          publicationFilterReason
        );
        const finalHashedSnapshot = mergeHashedSnapshot(existingDog, updateRow);
        for (const [field, kind] of Object.entries(classifyHashedFieldChanges(existingDog, finalHashedSnapshot))) {
          hashFieldChanges[field] ||= { representation_only: 0, prompt_ineffective: 0, potentially_material: 0 };
          hashFieldChanges[field][kind] += 1;
        }

        const update = supabase
          .from("dogs")
          .update(updateRow)
          .eq("id", existingDog.id);
        const { error } = await (pilotSourceId
          ? update.eq("ingestion_source_id", pilotSourceId).select("id").single()
          : update);

        if (error) {
          throw error;
        }

        updated += 1;
      } else if (publicationFilterReason) {
        filtered += 1;
        if (!pilotSourceId) console.log(`Not inserting ${dog.name}: ${publicationFilterReason}.`);
      } else {
        delete cleanDog._sourceLocationStatus;
        delete cleanDog._shelterWebsiteStatus;
        const tracksRescueGroupsDescription =
          String(cleanDog.rescuegroups_org_id || "") !== DACC_RESCUEGROUPS_ORG_ID;
        const dogWithHash = {
          ...cleanDog,
          source_description_hash: tracksRescueGroupsDescription
            ? computeTextContentHash(cleanDog.description)
            : null,
          source_description_conflict: false,
          source_content_hash: computeSourceContentHash(cleanDog),
        };

        const { error } = await supabase.from("dogs").insert(dogWithHash);

        if (error) {
          throw error;
        }

        inserted += 1;
      }
    } catch (error) {
      failed += 1;
      console.error(pilotSourceId ? "Pilot dog write failed" : `Could not sync ${dog.name}: ${error.message}`);
    }
  }

  console.log(
    `Upsert complete. Inserted ${inserted}. Updated ${updated}. Filtered ${filtered}. Failed ${failed}.`
  );

  return { inserted, updated, filtered, failed, hashFieldChanges };
}

async function markMissingDogsUnavailableForRescue(rescue, seenRescueGroupsIds) {
  console.log(`Checking for dogs no longer returned by ${rescue.name}...`);

  const { data: candidates, error: candidateError } = await supabase
    .from("dogs")
    .select("id, source, rescuegroups_id, rescuegroups_org_id, adoptable")
    .eq("rescuegroups_org_id", String(rescue.rescueGroupsOrgId))
    .eq("adoptable", true)
    .not("rescuegroups_id", "is", null);

  if (candidateError) {
    throw new Error(`Supabase stale-candidate lookup error: ${candidateError.message}`);
  }

  const staleDogs = planStaleDogs(
    candidates,
    rescue.rescueGroupsOrgId,
    seenRescueGroupsIds
  );
  if (staleDogs.length === 0) {
    console.log(`No missing adoptable dogs found for ${rescue.name}.`);
    return { staleMarked: 0 };
  }

  const { error } = await supabase
    .from("dogs")
    .update({
      adoptable: false,
      availability_status: "unavailable",
      unavailable_reason: "No longer returned by complete RescueGroups roster",
      last_checked_at: new Date().toISOString(),
    })
    .in("id", staleDogs.map((dog) => dog.id));

  if (error) {
    throw new Error(`Supabase unavailable update error: ${error.message}`);
  }

  console.log(`Availability check complete for ${rescue.name}.`);
  return { staleMarked: staleDogs.length };
}

function mergeManagedRescues(configuredRescues, registryRows, shelters) {
  const configuredByOrg = new Map(
    (configuredRescues || []).map((source) => [String(source.rescueGroupsOrgId), source])
  );
  const sheltersById = new Map((shelters || []).map((shelter) => [String(shelter.id), shelter]));

  return (registryRows || []).map((registry) => {
    const configured = configuredByOrg.get(String(registry.external_org_id)) || {};
    const shelter = registry.shelter_id
      ? sheltersById.get(String(registry.shelter_id)) || {}
      : {};
    return {
      ...configured,
      name: registry.display_name || configured.name || shelter.name,
      city: configured.city ?? shelter.city ?? null,
      state: configured.state ?? shelter.state ?? null,
      website: configured.website ?? shelter.website ?? null,
      applyUrl: configured.applyUrl ?? shelter.apply_url ?? null,
      rescueGroupsOrgId: String(registry.external_org_id),
      supabaseShelterId: registry.shelter_id || configured.supabaseShelterId || null,
      allowVerifiedEmptyRoster: configured.allowVerifiedEmptyRoster === true,
      enabled: registry.enabled === true,
      publicationEligible: registry.publication_eligible === true,
      ingestionSourceId: registry.id,
      ingestionSourceState: registry,
      privateObservationWindow: registry.private_observation_window || null,
      disabledReason: registry.disabled_reason || configured.disabledReason || null,
    };
  });
}

async function loadManagedRescues(configuredRescues, client = supabase) {
  const { data, error } = await client
    .from("ingestion_sources")
    .select("id,source_type,external_org_id,shelter_id,display_name,enabled,publication_eligible,last_sync_attempt_at,last_sync_status,last_successful_sync_at,disabled_reason,updated_at")
    .eq("source_type", "rescuegroups");
  if (error) throw new Error(`Could not load ingestion source controls: ${error.message}`);

  const privateIds = (data || []).filter(row => row.enabled && !row.publication_eligible).map(row => row.id);
  const { data: windows, error: windowError } = !privateIds.length ? {data:[]} : await client.from("expansion_observation_windows")
    .select("id,source_id,external_org_id,shelter_id,selection_fingerprint,authorization_fingerprint,selection_generated_at,selected_dog_count,expires_at,attempts,status")
    .in("source_id", privateIds);
  if (windowError) console.error("Private observation window data unavailable; staged private sources will be deferred.");
  const windowsBySource = new Map((windowError ? [] : windows || []).map(window => [String(window.source_id), window]));
  const managedRows = (data || []).map(row => ({ ...row,
    private_observation_window:windowsBySource.get(String(row.id)) || null,
    no_window_history:!windowError && Array.isArray(windows) && !windowsBySource.has(String(row.id)),
  }));

  const shelterIds = [...new Set(managedRows.map((row) => row.shelter_id).filter(Boolean))];
  let shelters = [];
  if (shelterIds.length > 0) {
    const { data: shelterRows, error: shelterError } = await client
      .from("shelters")
      .select("id,name,city,state,website,apply_url")
      .in("id", shelterIds);
    if (shelterError) throw new Error(`Could not load ingestion source shelters: ${shelterError.message}`);
    shelters = shelterRows || [];
  }

  return mergeManagedRescues(configuredRescues, managedRows, shelters);
}

// Scheduled private work cannot fall through to the ordinary write path
// even if the registry changed between planning and process startup.
function bindObservationPlan(rescues, raw, scope) {
  const plan = JSON.parse(raw);
  if (!Array.isArray(plan) || !plan.length || plan.length > 2 || plan.length !== rescues.length ||
      plan.map(item => item.org).join(",") !== scope || new Set(plan.map(item => item.org)).size !== plan.length)
    throw Error("private_observation_scope_invalid");
  for (const rescue of rescues) {
    const item = plan.find(entry => entry.org === String(rescue.rescueGroupsOrgId));
    const window = rescue.privateObservationWindow;
    if (!item || !window || window.id !== item.id || window.attempts !== item.attempts ||
        !Number.isSafeInteger(item.attempts) || item.attempts < 0 || item.attempts >= 4 ||
        !rescue.enabled || rescue.publicationEligible !== false || rescue.ingestionSourceState.publication_eligible !== false ||
        rescue.disabledReason !== STAGED_OBSERVATION_MARKER)
      throw Error("private_observation_plan_changed");
  }
}

// Retain the existing daily, aggregate-only observation for the one private
// source already operating before windows existed. No new source or scheduler
// can use this path. Any window history, including revocation, rules it out.
function existingDailyObservation(rescue, env = process.env) {
  const row = rescue.ingestionSourceState;
  return env.GITHUB_WORKFLOW === "Sync RescueGroups Dogs" && env.GITHUB_REF === "refs/heads/main" &&
    env.GITHUB_REPOSITORY_ID === "1120202596" && !env.RG_PRIVATE_OBSERVATION_PLAN &&
    row?.no_window_history === true && row.enabled === true && row.publication_eligible === false &&
    row.disabled_reason === STAGED_OBSERVATION_MARKER && !rescue.privateObservationWindow &&
    createHash("sha256").update(JSON.stringify([row.id,row.external_org_id,row.shelter_id])).digest("hex") ===
      "9dadc8a8d91525ac6b8f6116ea1b4bd1742f2ca9436e40c2ed68212181c0a7e1";
}

async function startIngestionRun(rescue) {
  if (rescue.disabledReason === STAGED_OBSERVATION_MARKER && !existingDailyObservation(rescue)) {
    const w = rescue.privateObservationWindow;
    const { data, error } = await supabase.rpc("claim_private_expansion_observation", {
      p_window_id:w.id, p_attempts:w.attempts, p_source_id:rescue.ingestionSourceId,
      p_external_org_id:String(rescue.rescueGroupsOrgId), p_shelter_id:rescue.supabaseShelterId,
      p_authorization_fingerprint:w.authorization_fingerprint, p_selection_fingerprint:w.selection_fingerprint,
    });
    if (error || !data) throw Error("private_observation_claim_rejected");
    return data;
  }
  const now = new Date().toISOString();
  let start = supabase.from("ingestion_sources")
    .update({ last_sync_attempt_at: now, last_sync_status: "running", last_error: null, updated_at: now })
    .eq("id", rescue.ingestionSourceId);
  if (rescue.disabledReason === STAGED_OBSERVATION_MARKER) {
    const version = rescue.ingestionSourceState?.updated_at;
    if (!version) throw Error("private_daily_snapshot_missing");
    start = start.eq("updated_at",version).eq("enabled",true).eq("publication_eligible",false)
      .eq("disabled_reason",STAGED_OBSERVATION_MARKER).select("id").single();
  }
  const { error: sourceError } = await start;
  if (sourceError) throw new Error(`Could not mark ${rescue.name} sync running: ${sourceError.message}`);

  const { data, error } = await supabase
    .from("ingestion_runs")
    .insert({ ingestion_source_id: rescue.ingestionSourceId, status: "running", started_at: now })
    .select("id")
    .single();
  if (error) throw new Error(`Could not create ingestion run for ${rescue.name}: ${error.message}`);
  return data.id;
}

async function finishIngestionRun(rescue, runId, outcome) {
  const now = new Date().toISOString();
  const failed = Number(outcome.upsertResult?.failed || (outcome.error && !outcome.error.upsertResult ? 1 : 0));
  const quarantineReason = outcome.roster?.quarantineReason;
  const status = outcome.error?.partial ? "partial" : outcome.error ? "failed" : failed > 0 || quarantineReason ? "partial" : "success";
  const errorSummary = outcome.error ? describeError(outcome.error).slice(0, 2000) : quarantineReason || null;
  const runUpdate = {
    finished_at: now,
    status,
    fetched_count: Number(outcome.roster?.count || outcome.error?.roster?.count || 0),
    inserted_count: Number(outcome.upsertResult?.inserted || outcome.error?.upsertResult?.inserted || 0),
    updated_count: Number(outcome.upsertResult?.updated || outcome.error?.upsertResult?.updated || 0),
    filtered_count: Number(outcome.upsertResult?.filtered || outcome.error?.upsertResult?.filtered || 0),
    stale_marked_count: Number(outcome.staleResult?.staleMarked || 0),
    failed_count: failed,
    error_summary: errorSummary,
    ...(outcome.roster?.rosterFingerprint ? { roster_fingerprint: outcome.roster.rosterFingerprint } : {}),
  };
  const { error: runError } = await supabase.from("ingestion_runs").update(runUpdate).eq("id", runId);
  if (runError) console.error(`Could not finalize ingestion run ${runId}: ${runError.message}`);

  const sourceUpdate = {
    last_sync_status: status,
    last_error: errorSummary,
    updated_at: now,
    ...(status === "success" ? { last_successful_sync_at: now } : {}),
  };
  const { error: sourceError } = await supabase
    .from("ingestion_sources")
    .update(sourceUpdate)
    .eq("id", rescue.ingestionSourceId);
  if (sourceError) console.error(`Could not finalize source ${rescue.name}: ${sourceError.message}`);
}

async function syncConfiguredRescues({
  rescues,
  fetchDogs = fetchDogsForRescue,
  attachShelters = (dogs) => attachShelterIdsToDogs(supabase, dogs),
  upsert = upsertDogs,
  markUnavailable = markMissingDogsUnavailableForRescue,
  logger = console,
  onRunStart = null,
  onRunFinish = null,
  pilotPolicy = process.env.RG_PILOT_PUBLIC_POLICY,
  pilotGet,
  providerApiKey = RESCUEGROUPS_API_KEY,
  readIdentities = async () => (await import("./scripts/inventoryAgent.mjs")).readAll(
    supabase, "dogs", "id,ingestion_source_id,source,rescuegroups_org_id,rescuegroups_id,external_id,adoption_url,photo_url"),
}) {
  let totalUpserted = 0;
  const failures = [];
  const sourceOutcomes = [];
  const hashFieldChanges = {};

  for (const rescue of rescues) {
    let runId = null;
    try {
      if (rescue.enabled === false) {
        logger.log(`Skipping disabled source ${rescue.name}: ${rescue.disabledReason || "disabled by source control"}.`);
        sourceOutcomes.push(sourceOutcome(rescue, "disabled"));
        continue;
      }
      if (!rescue.supabaseShelterId && !rescue.rescueGroupsOrgId) {
        logger.log(`Skipping ${rescue.name}: missing shelter and RescueGroups org IDs.`);
        sourceOutcomes.push(sourceOutcome(rescue, "unverified", { error_category: "missing_source_identity" }));
        continue;
      }

      const cadence = privateObservationDeferral(rescue);
      if (cadence?.status === "deferred") {
        logger.log(`Deferring private observation for ${rescue.name} until ${cadence.deferred_until}.`);
        sourceOutcomes.push(sourceOutcome(rescue, "deferred", cadence));
        continue;
      }
      if (cadence?.status === "unverified") {
        const error = new Error(cadence.error_category);
        failures.push({ rescue, error });
        sourceOutcomes.push(sourceOutcome(rescue, "unverified", cadence));
        continue;
      }

      const observing = observationOnly(rescue);
      const pilot = !observing && rescue.disabledReason === PILOT_MARKER;
      const windowed = observing && rescue.disabledReason === STAGED_OBSERVATION_MARKER && !existingDailyObservation(rescue);
      let observationGrant = null;
      if (windowed) {
        const window = rescue.privateObservationWindow;
        const selectedAt = Date.parse(window?.selection_generated_at || "");
        const expiresAt = Date.parse(window?.expires_at || "");
        if (!window || window.status !== "active" || String(window.source_id) !== String(rescue.ingestionSourceId) ||
            String(window.external_org_id) !== String(rescue.rescueGroupsOrgId) ||
            String(window.shelter_id) !== String(rescue.supabaseShelterId) || !Number.isSafeInteger(window.selected_dog_count) ||
            window.selected_dog_count < 1 || window.selected_dog_count > 250 || !Number.isFinite(selectedAt) ||
            selectedAt > Date.now() || !Number.isFinite(expiresAt) || Date.now() >= expiresAt ||
            Date.now() >= selectedAt + 24 * 60 * 60 * 1000) {
          sourceOutcomes.push(sourceOutcome(rescue, "deferred", {error_category:"private_observation_window_missing_or_expired"}));
          continue;
        }
        observationGrant = pilotGrant(pilotPolicy, rescue.rescueGroupsOrgId, rescue.state);
        const { authorizationFingerprint } = await import("./scripts/privateObservationScheduler.mjs");
        if (authorizationFingerprint(JSON.parse(pilotPolicy), rescue.rescueGroupsOrgId, rescue.state) !== window.authorization_fingerprint) {
          failures.push({rescue,error:new Error("private_observation_authorization_scope_changed")});
          sourceOutcomes.push(sourceOutcome(rescue,"unverified",{error_category:"private_observation_authorization_scope_changed"}));
          continue;
        }
      }

      if (onRunStart) runId = await onRunStart(rescue);

      if (pilot) {
        if (!rescue.ingestionSourceId || !rescue.supabaseShelterId) throw Error("missing_pilot_identity");
        pilotGrant(pilotPolicy, rescue.rescueGroupsOrgId, rescue.state);
        pilotGet ??= (await import("./scripts/inventoryProviders.mjs")).probeBudget().get;
      }
      const result = await reconcileCompleteRoster({
        source: rescue,
        fetchRoster: async () => {
          const fetched = await fetchDogs(rescue);
          if (observing || pilot) {
            // A private run may record aggregate health only. No shelter resolution,
            // updates to existing dogs, inserts, or reconciliation of absent IDs.
            const { roster, dogs } = fetched;
            if (!roster?.complete || roster.quarantineReason || !Number.isSafeInteger(roster.count) || roster.count < 1 ||
                roster.count > 250 || roster.authoritativeIds?.size !== roster.count ||
                !Array.isArray(dogs) || dogs.length !== roster.count ||
                new Set(dogs.map(dog => String(dog.rescuegroups_id))).size !== roster.count ||
                dogs.some(dog => !roster.authoritativeIds.has(String(dog.rescuegroups_id)) ||
                  String(dog.rescuegroups_org_id) !== String(rescue.rescueGroupsOrgId))) {
              throw new Error("Unverified pilot roster");
            }
            if (windowed) {
              if (!observationGrant || rescue.disabledReason !== STAGED_OBSERVATION_MARKER)
                throw Error("private_observation_authorization_invalid");
              roster.rosterFingerprint = rosterFingerprint(providerApiKey,
                rescue.rescueGroupsOrgId, dogs, observationGrant);
            }
            if (pilot) {
              const mappedDogs = await screenPilot({ rescue, dogs, existing: await readIdentities(),
                get: pilotGet, policy: pilotPolicy });
              const verified = mappedDogs.filter(dog => !dog._publicationFilterReason).length;
              logger.log(`Pilot listing verification: ${verified} verified, ${dogs.length - verified} withheld.`);
              return { ...roster, mappedDogs, quarantineReason: verified ? null : "No verified pilot listings" };
            }
            return { ...roster, staleMarkingAllowed: false, mappedDogs: dogs };
          }
          if (Array.isArray(fetched)) {
            const authoritativeIds = new Set(
              fetched.map((dog) => String(dog.rescuegroups_id)).filter(Boolean)
            );
            return {
              complete: true,
              staleMarkingAllowed: authoritativeIds.size > 0,
              quarantineReason:
                authoritativeIds.size === 0 ? "Unverified zero-result roster" : null,
              authoritativeIds,
              mappedDogs: fetched,
            };
          }
          return fetched.roster
            ? { ...fetched.roster, mappedDogs: fetched.dogs }
            : fetched;
        },
        mapRoster: async (roster) => {
          const dogs = roster.mappedDogs || roster.animals || [];
          if (!observing && !pilot) await attachShelters(dogs);
          return { rows: dogs };
        },
        upsert: async (dogs) => observing
          ? { inserted: 0, updated: 0, filtered: dogs.length, failed: 0 }
          : pilot ? upsert(dogs, rescue.ingestionSourceId) : upsert(dogs),
        markUnavailable: async (currentRescue, seenIds) =>
          markUnavailable(currentRescue, seenIds),
      });

      const syncResult = result.upsertResult;

      for (const [field, counts] of Object.entries(syncResult.hashFieldChanges || {})) {
        hashFieldChanges[field] ||= { representation_only: 0, prompt_ineffective: 0, potentially_material: 0 };
        hashFieldChanges[field].representation_only += counts.representation_only;
        hashFieldChanges[field].prompt_ineffective += counts.prompt_ineffective;
        hashFieldChanges[field].potentially_material += counts.potentially_material;
      }

      totalUpserted += syncResult.inserted + syncResult.updated;
      if (onRunFinish) await onRunFinish(rescue, runId, result);
      const sourceDetails = { fetched: result.roster.count, ...syncResult };
      if (result.roster.quarantineReason) {
        sourceOutcomes.push(sourceOutcome(rescue, "partial", {
          ...sourceDetails,
          error_category: pilot ? "unverified_pilot_listings" : "unverified_empty_roster",
        }));
      } else {
        sourceOutcomes.push(sourceOutcome(rescue, "success", {
          ...sourceDetails,
          last_successful_sync_at: new Date().toISOString(),
        }));
      }
    } catch (error) {
      if (onRunFinish && runId) await onRunFinish(rescue, runId, { error });
      failures.push({ rescue, error });
      if (error.upsertResult?.hashFieldChanges) {
        for (const [field, counts] of Object.entries(error.upsertResult.hashFieldChanges)) {
          hashFieldChanges[field] ||= { representation_only: 0, prompt_ineffective: 0, potentially_material: 0 };
          hashFieldChanges[field].representation_only += counts.representation_only;
          hashFieldChanges[field].prompt_ineffective += counts.prompt_ineffective;
          hashFieldChanges[field].potentially_material += counts.potentially_material;
        }
      }
      sourceOutcomes.push(sourceOutcome(rescue, error.partial ? "partial" : "failed", {
        fetched: error.roster?.count || 0,
        ...error.upsertResult,
        error_category: safeSourceErrorCategory(error),
      }));
      logger.error(`Error syncing ${rescue.name}: ${describeError(error)}`);
    }
  }

  if (failures.length > 0) {
    const failedNames = failures.map(({ rescue }) => rescue.name).join(", ");
    const error = new Error(
      `RescueGroups refresh failed for ${failures.length}/${rescues.length} configured source(s): ${failedNames}. Later workflow steps must not run against an incomplete refresh.`
    );
    error.sourceOutcomes = sourceOutcomes;
    error.hashFieldChanges = hashFieldChanges;
    throw error;
  }

  return { totalUpserted, failures: 0, sourceOutcomes, hashFieldChanges };
}

function sourceOutcome(rescue, status, details = {}) {
  const registry = rescue.ingestionSourceState || {};
  return {
    source: String(rescue.name || registry.display_name || "Unknown source").slice(0, 160),
    enabled: rescue.enabled !== false,
    publication_eligible: rescue.publicationEligible === true || registry.publication_eligible === true,
    status,
    last_successful_sync_at: details.last_successful_sync_at || registry.last_successful_sync_at || null,
    fetched_count: Number(details.fetched || 0),
    inserted_count: Number(details.inserted || 0),
    updated_count: Number(details.updated || 0),
    failed_count: Number(details.failed || 0),
    error_category: details.error_category || null,
    ...(details.deferred_until ? { deferred_until: details.deferred_until } : {}),
  };
}

async function writeSyncHealthArtifact({ sourceOutcomes, hashFieldChanges, runId, attempt, repository, headSha, artifactPath = "monitoring-output/rescuegroups-sync-status.json", summaryPath = process.env.GITHUB_STEP_SUMMARY }) {
  await fs.mkdir("monitoring-output", { recursive: true });
  const payload = {
    schema_version: 1,
    repository: repository || null,
    run_id: runId || null,
    run_attempt: Number(attempt) || 1,
    head_sha: headSha || null,
    generated_at: new Date().toISOString(),
    sources: sourceOutcomes || [],
    hashed_field_changes: hashFieldChanges || {},
  };
  await fs.writeFile(artifactPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  if (summaryPath) {
    const failed = payload.sources.filter((source) => ["failed", "partial", "unverified"].includes(source.status));
    const deferred = payload.sources.filter((source) => source.status === "deferred").length;
    const complete = failed.length === 0;
    const lines = [
      "## RescueGroups source health",
      `Overall refresh: ${complete ? `complete${deferred ? ` with ${deferred} intentional private observation deferral(s)` : ""}` : `partial or unverified (${failed.length} source(s) need review)`}`,
      "",
      "| Source | Status | Last successful sync (UTC) | Inserted | Updated | Failed upserts | Safe diagnostic |",
      "|---|---|---|---:|---:|---:|---|",
      ...payload.sources.map((source) => `| ${source.source.replaceAll("|", "\\|")} | ${source.status} | ${source.last_successful_sync_at || "unknown"} | ${source.inserted_count} | ${source.updated_count} | ${source.failed_count} | ${source.error_category || "—"} |`),
      "",
      "Hashed-field changes are aggregate counts only; source text and dog identifiers are not included.",
      `\n\`\`\`json\n${JSON.stringify(payload.hashed_field_changes)}\n\`\`\``,
      "",
    ];
    await fs.appendFile(summaryPath, `${lines.join("\n")}\n`, "utf8");
  }
  console.log(`Private sanitized source-health artifact written: ${artifactPath}`);
  return artifactPath;
}

async function main() {
  validateEnvironment();
  console.log("Environment variables loaded.");
  supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

  console.log("Starting Hooman Finder RescueGroups sync...");

  let managedRescues = await loadManagedRescues(RESCUES);
  const orgIdsArgument = process.argv.find((value) => value.startsWith("--org-ids="));
  if (orgIdsArgument) {
    const requestedIds = new Set(
      orgIdsArgument.slice("--org-ids=".length).split(",").map((value) => value.trim()).filter(Boolean)
    );
    const foundIds = new Set(managedRescues.map((source) => String(source.rescueGroupsOrgId)));
    const missingIds = [...requestedIds].filter((id) => !foundIds.has(id));
    if (missingIds.length > 0) {
      throw new Error(`Requested RescueGroups organizations are not registered: ${missingIds.join(", ")}`);
    }
    managedRescues = managedRescues.filter((source) => requestedIds.has(String(source.rescueGroupsOrgId)));
  }
  const { RG_PRIVATE_OBSERVATION_PLAN: plan, RG_PRIVATE_OBSERVATION_ORG_IDS: scope } = process.env;
  if (plan !== undefined || scope !== undefined) {
    if (!plan || !scope || orgIdsArgument !== "--org-ids=" + scope) throw Error("private_observation_scope_invalid");
    bindObservationPlan(managedRescues, plan, scope);
  } else {
    // Only the bounded scheduler may consume a managed observation window.
    for (const source of managedRescues) {
      if (source.disabledReason === STAGED_OBSERVATION_MARKER) source.privateObservationWindow = null;
    }
  }
  const enabledCount = managedRescues.filter((rescue) => rescue.enabled !== false).length;
  console.log(`Enabled rescues: ${enabledCount}; disabled: ${managedRescues.length - enabledCount}`);

  let syncResult;
  try {
    syncResult = await syncConfiguredRescues({
      rescues: managedRescues,
      onRunStart: startIngestionRun,
      onRunFinish: finishIngestionRun,
    });
  } catch (error) {
    await writeSyncHealthArtifact({
      sourceOutcomes: error.sourceOutcomes || [],
      hashFieldChanges: error.hashFieldChanges || {},
      runId: process.env.GITHUB_RUN_ID,
      attempt: process.env.GITHUB_RUN_ATTEMPT,
      repository: process.env.GITHUB_REPOSITORY,
      headSha: process.env.GITHUB_SHA,
    });
    throw error;
  }
  await writeSyncHealthArtifact({
    sourceOutcomes: syncResult.sourceOutcomes,
    hashFieldChanges: syncResult.hashFieldChanges,
    runId: process.env.GITHUB_RUN_ID,
    attempt: process.env.GITHUB_RUN_ATTEMPT,
    repository: process.env.GITHUB_REPOSITORY,
    headSha: process.env.GITHUB_SHA,
  });

  console.log("");
  console.log(`Sync complete. Total dogs inserted/updated: ${syncResult.totalUpserted}`);
  console.log(`Hashed source field change diagnostics: ${JSON.stringify(syncResult.hashFieldChanges)}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error("Fatal sync error:", error);
    process.exit(1);
  });
}

module.exports = {
  applyPublicationFilterToExistingUpdate,
  applySourceDescriptionProvenance,
  buildExistingDogUpdate,
  buildRequestBody,
  describeError,
  safeSourceErrorCategory,
  fetchOnePageForRescue,
  fetchDogsForRescue,
  getAdoptionUrl,
  getDogPublicationFilterReason,
  isRetryableRescueGroupsError,
  mapAnimalToDogRow,
  markMissingDogsUnavailableForRescue,
  mergeManagedRescues,
  privateObservationDeferral,
  bindObservationPlan,
  existingDailyObservation,
  loadManagedRescues,
  syncConfiguredRescues,
  sourceOutcome,
  writeSyncHealthArtifact,
};

// scripts/enrich-dogs-ai.cjs
// AI dog trait enrichment using plain fetch instead of the OpenAI SDK.
//
// Writes:
// - dogs.ai_traits = full detailed JSON
// - dogs.bio_good_with_kids = yes / most_likely / may_do_well / older_children_only / no / unknown
// - dogs.bio_good_with_dogs = yes / most_likely / may_do_well / selective / only_dog / no / unknown
// - dogs.bio_good_with_cats = yes / most_likely / may_do_well / selective / no / unknown
// - dogs.bio_first_time_friendly = yes / most_likely / may_do_well / no / unknown
// - dogs.bio_potty_trained = yes / most_likely / may_do_well / no / unknown
// - dogs.bio_energy_level = low / medium_low / medium / medium_high / high / unknown
// - dogs.bio_shedding_level = low / medium / high / unknown
// - dogs.bio_max_alone_hours = integer or null
// - dogs.bio_max_alone_hours_label = 1-2 / 3-4 / 5-6 / 7-8 / unknown
// - dogs.bio_exercise_needs = low / medium_low / medium / medium_high / high / unknown
// - dogs.bio_training_needs = low / medium_low / medium / medium_high / high / unknown
// - dogs.bio_barking_level = quiet / some / unknown (mirrors structured barking_level vocab)
// - dogs.bio_grooming_level = low / moderate / high / unknown (mirrors structured grooming_level vocab)
//
// IMPORTANT: bio_barking_level and bio_grooming_level are NEW columns that do not
// exist in the dogs table yet. Add them before running without --dry-run:
//   ALTER TABLE dogs ADD COLUMN IF NOT EXISTS bio_barking_level text;
//   ALTER TABLE dogs ADD COLUMN IF NOT EXISTS bio_grooming_level text;
//
// Run:
//   node scripts/enrich-dogs-ai.cjs --limit=1 --force
//   node scripts/enrich-dogs-ai.cjs --limit=25
//   node scripts/enrich-dogs-ai.cjs --limit=25 --force
//   node scripts/enrich-dogs-ai.cjs --limit=5 --dry-run   (calls OpenAI, prints results, writes nothing)
//   node scripts/enrich-dogs-ai.cjs --drain --limit=25 --max-batches=20 --max-attempts=3

const { HASHED_FIELDS } = require("./dog-enrichment-hash.cjs");
const fs = require("node:fs/promises");
const { DACC_RESCUEGROUPS_ORG_ID } = require("./rescuegroups-shelter-utils.cjs");
const { isGenericDescription } = require("./enrich-dacc-bios.cjs");

const AI_ENRICHMENT_VERSION = "dog-ai-traits-v14-explicit-evidence-safety";
const DEFAULT_LIMIT = 10;
const DEFAULT_MAX_BATCHES = 20;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 5000;
const OPENAI_TIMEOUT_MS = 60_000;
const MAX_ERROR_SUMMARY_LENGTH = 2000;
const MODEL = "gpt-4o-mini";
// Standard API token rates (USD per million tokens); keep this estimate
// synchronized with the provider's published pricing. The source of truth
// for billed usage remains the token counters stored for each run.
const MODEL_INPUT_USD_PER_MILLION = 0.15;
const MODEL_OUTPUT_USD_PER_MILLION = 0.60;
const OPENAI_URL = "https://api.openai.com/v1/chat/completions";

const BIO_VALUES = new Set([
  "yes",
  "most_likely",
  "may_do_well",
  "selective",
  "only_dog",
  "older_children_only",
  "no",
  "unknown",
]);
const KIDS_BIO_VALUES = new Set(["yes", "most_likely", "may_do_well", "older_children_only", "no", "unknown"]);
const DOGS_BIO_VALUES = new Set(["yes", "most_likely", "may_do_well", "selective", "only_dog", "no", "unknown"]);
const CATS_BIO_VALUES = new Set(["yes", "most_likely", "may_do_well", "selective", "no", "unknown"]);
const ENERGY_VALUES = new Set(["low", "medium_low", "medium", "medium_high", "high", "unknown"]);
const SHEDDING_VALUES = new Set(["low", "medium", "high", "unknown"]);
const BARKING_VALUES = new Set(["quiet", "some", "unknown"]);
const GROOMING_VALUES = new Set(["low", "moderate", "high", "unknown"]);
const ALONE_HOURS_LABELS = new Set(["1-2", "3-4", "5-6", "7-8", "unknown"]);

let supabase = null;
let openAiApiKey = "";
let activeAiRunId = null;
let activeAiRunStats = null;
let activeAiRunFailures = [];
const runTokenUsage = { input: 0, output: 0, total: 0 };

function initializeRuntime() {
  require("dotenv").config({ path: ".env.local" });
  const { createClient } = require("@supabase/supabase-js");
  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  openAiApiKey = process.env.OPENAI_API_KEY || "";

  if (!supabaseUrl) throw new Error("Missing VITE_SUPABASE_URL in .env.local");
  if (!serviceRoleKey) throw new Error("Missing SUPABASE_SERVICE_ROLE_KEY in .env.local");
  if (!openAiApiKey) throw new Error("Missing OPENAI_API_KEY in .env.local");

  supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}

function getArg(name, fallback = null) {
  const prefix = `--${name}=`;
  const found = process.argv.find((arg) => arg.startsWith(prefix));
  if (!found) return fallback;
  return found.slice(prefix.length);
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function validateDogId(value) {
  if (!value) return null;
  const dogId = String(value).trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(dogId)) {
    throw new Error("--dog-id must be a valid UUID.");
  }
  return dogId;
}

function validateRunMode({ drain, force, dryRun, dogId }) {
  if (drain && (force || dryRun || dogId)) {
    throw new Error("--drain cannot be combined with --force, --dry-run, or --dog-id.");
  }
  if (dogId && force) {
    throw new Error("--dog-id cannot be combined with --force; targeted dogs must remain normally eligible.");
  }
}

function parseBoundedPositiveInteger(value, fallback, { name, max }) {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new Error(`${name} must be an integer between 1 and ${max}.`);
  }
  return parsed;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanText(value, maxLength = 5000) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function booleanOrNull(value) {
  return value === true || value === false ? value : null;
}

function hasOlderChildrenOnlySourceQuality(qualities) {
  const values = Array.isArray(qualities)
    ? qualities
    : String(qualities || "").split(/[,;|]/);
  return values.some((value) => {
    const token = String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    return token === "olderkidsonly" || token === "olderchildrenonly";
  });
}

function resolveSourceChildCompatibility(dog) {
  const broadValue = booleanOrNull(dog?.good_with_kids);
  if (broadValue === false) return "no";
  if (hasOlderChildrenOnlySourceQuality(dog?.qualities)) return "older_children_only";
  if (broadValue === true) return "yes";
  return "unknown";
}

function isClearlyPuppy({ ageYears, ageText }) {
  const text = String(ageText || "").toLowerCase();

  if (text.includes("puppy")) return true;

  // age_years is unreliable for some listings (observed cases store the raw
  // month count as if it were years, e.g. age_text "9 Months" with
  // age_years: 9). A months-only age_text with no "year" wording is a more
  // trustworthy puppy signal than age_years in that case, so it is checked
  // first.
  const monthMatch = text.match(/(\d+)\s*months?/);
  if (monthMatch && !text.includes("year")) {
    return Number(monthMatch[1]) < 18;
  }

  // Number(null) coerces to 0, which is finite — without the explicit
  // null/undefined check, every dog with a missing age_years would read
  // as "0 years old" and incorrectly test as a puppy here.
  const n = Number(ageYears);
  if (ageYears !== null && ageYears !== undefined && Number.isFinite(n)) return n < 1.5;

  return false;
}

function breedIncludesAny(breed, phrases) {
  const text = String(breed || "").toLowerCase();
  if (!text) return false;
  return phrases.some((phrase) => text.includes(phrase));
}

// ---------------------------------------------------------------------------
// Breed-based shedding estimation
// ---------------------------------------------------------------------------
// Breed text is split into components (see splitBreedComponents) and EVERY
// matching breed across every component is collected, not just the first one
// found in list order. That means a mixed-breed dog whose breed text names
// two breeds that disagree on shedding level gets a real weighted average
// instead of silently deferring to whichever breed happens to appear earlier
// in this file. Generic breed-GROUP labels (Retriever, Spaniel, Bulldog,
// Mountain Dog, Terrier, Hound, Shepherd) are only consulted for a component
// that does NOT itself name a specific breed (see matchBreedTiers) — so a
// generic alias embedded inside a specific breed's own name (e.g. "Retriever"
// inside "Golden Retriever") never counts as a second signal, but a generic
// label that appears as its own separate listed component (e.g. "Shepherd" in
// "Poodle / Shepherd / Mixed") still contributes. Generic signals always carry
// both lower confidence and lower signal weight than any specific named breed
// (see signalWeight below and combineShedding's weighted rank).
const SPECIFIC_BREED_SHEDDING_TIERS = [
  {
    level: "low",
    confidence: 0.78,
    label: "hairless/very-low-coat breed",
    breeds: ["hairless", "chinese crested", "xoloitzcuintli", "xolo", "peruvian inca orchid", "peruvian hairless"],
  },
  {
    level: "low",
    confidence: 0.66,
    label: "low-shedding curly/continuously-growing-coat breed",
    breeds: ["poodle", "bichon", "maltese", "shih tzu", "yorkshire terrier", "yorkie"],
  },
  {
    level: "high",
    confidence: 0.68,
    label: "double-coated breed commonly high-shedding",
    breeds: [
      "husky",
      "german shepherd",
      "golden retriever",
      "labrador",
      "akita",
      "great pyrenees",
      "samoyed",
      "bernese",
      "newfoundland",
      "shiba inu",
      "pomeranian",
      "anatolian shepherd",
    ],
  },
  {
    // AKC rates Rottweiler shedding 3/5 ("moderate"), explicitly noted as
    // shedding significantly less than Golden Retriever/German Shepherd/
    // Husky, despite a similar general body type. Moved out of the "high"
    // bucket above after a breed-mapping audit found the two were not
    // equivalent.
    level: "medium",
    confidence: 0.62,
    label: "double-coated but AKC-documented as moderate (3/5), below German Shepherd/Husky/Golden Retriever",
    breeds: ["rottweiler"],
  },
  {
    level: "low",
    confidence: 0.58,
    label: "short single-coat breed commonly low-shedding",
    breeds: [
      "pit bull",
      "boxer",
      "chihuahua",
      "doberman",
      "greyhound",
      "american staffordshire terrier",
      "staffordshire bull terrier",
      "amstaff",
      "basenji",
      "pointer",
    ],
  },
  {
    // Breed sources describe Vizsla shedding as real and moderate
    // year-round despite the short coat — not minimal like the other
    // short-coated breeds above. Moved out of the "low" bucket after the
    // same audit.
    level: "medium",
    confidence: 0.5,
    label: "short-coated but breed sources document real, regular moderate shedding",
    breeds: ["vizsla"],
  },
  {
    // Breed sources describe regular, moderate-to-significant shedding for
    // Weimaraners (one source rates it 4/5) despite the short coat — not
    // minimal like the other short-coated breeds above. Moved out of the
    // "low" bucket after the same audit.
    level: "medium",
    confidence: 0.55,
    label: "short-coated but breed sources document real, regular moderate-to-significant shedding",
    breeds: ["weimaraner"],
  },
  {
    level: "medium",
    confidence: 0.56,
    label: "short/single-coated breed commonly moderate-shedding",
    breeds: ["beagle", "dachshund", "cocker spaniel", "catahoula", "plott hound"],
  },
].map((tier) => ({ ...tier, signalWeight: 1.0 }));

// Generic breed-GROUP labels. These genuinely vary shedding-wise from one
// specific breed to another within the group (e.g. wiry low-shed terriers
// vs. smooth moderate-shedding ones), so confidence is kept noticeably lower
// than any specific named breed above — Terrier and Hound in particular are
// given very low confidence rather than omitted entirely, since an honest
// low-confidence estimate is preferable to "unknown" for a trait this
// low-stakes (shedding is not a safety-sensitive compatibility claim).
const GENERIC_BREED_GROUP_SHEDDING_TIERS = [
  {
    level: "medium",
    confidence: 0.5,
    label: "generic shepherd-type breed label",
    breeds: ["shepherd"],
  },
  {
    level: "high",
    confidence: 0.5,
    label: "generic retriever-type breed label (most retriever breeds are double-coated, moderate-to-heavy shedders)",
    breeds: ["retriever"],
  },
  {
    level: "medium",
    confidence: 0.45,
    label: "generic spaniel-type breed label",
    breeds: ["spaniel"],
  },
  {
    level: "medium",
    confidence: 0.42,
    label: "generic bulldog-type breed label (sources disagree between low and moderate)",
    breeds: ["bulldog"],
  },
  {
    level: "high",
    confidence: 0.5,
    label: "generic mountain-dog-type breed label (most Mountain Dog breeds are heavy double-coated shedders)",
    breeds: ["mountain dog"],
  },
  {
    level: "medium",
    confidence: 0.35,
    label: "generic terrier-type breed label (shedding varies widely by terrier sub-type)",
    breeds: ["terrier"],
  },
  {
    level: "medium",
    confidence: 0.38,
    label: "generic hound-type breed label (shedding varies widely by hound sub-type)",
    breeds: ["hound"],
  },
].map((tier) => ({ ...tier, signalWeight: 0.5 }));

const SHEDDING_LEVEL_RANK = { low: 1, medium: 2, high: 3 };
const SHEDDING_RANK_LEVEL = { 1: "low", 2: "medium", 3: "high" };
const SHEDDING_CONFLICT_PENALTY = 0.75;
const MIN_COMBINED_SHEDDING_CONFIDENCE = 0.3;

// Breed strings from shelters/RescueGroups list parent breeds as separate
// "/"-delimited components, e.g. "Poodle (Standard) / Shepherd / Mixed" or
// "Golden Retriever Mix". Splitting into components (rather than substring-
// matching the whole string at once) is what lets a generic group like
// "Shepherd" be recognized as a genuinely separate named parent breed, while
// still never firing on a generic alias that's merely embedded inside a
// specific breed's own name (e.g. "Retriever" inside "Golden Retriever" is
// the SAME component, not a second one).
function splitBreedComponents(breedText) {
  return parseBreedComponents(breedText).components;
}

function parseBreedComponents(breedText) {
  const text = String(breedText || "").toLowerCase();
  if (!text) return { components: [], hasUnknownMixedComponent: false };

  const components = [];
  let hasUnknownMixedComponent = false;
  for (const rawPart of text.split("/")) {
    const withoutAnnotations = rawPart.replace(/\([^)]*\)/g, " ").trim();
    if (/\b(?:mixed|mix|unknown)\b/.test(withoutAnnotations)) {
      hasUnknownMixedComponent = true;
    }
    const component = withoutAnnotations
      .replace(/\bmixed\b|\bmix\b|\bunknown\b/g, " ")
      .replace(/^breed$|^type$/, " ")
      .trim();
    if (component) components.push(component);
  }
  return { components, hasUnknownMixedComponent };
}

function matchComponentTiers(component, tiers) {
  const matches = [];
  for (const tier of tiers) {
    const matchedBreed = tier.breeds.find((phrase) => component.includes(phrase));
    if (matchedBreed) matches.push({ ...tier, matchedBreed });
  }
  return matches;
}

// Walks each listed breed component independently. A component that matches
// any specific named breed is recorded as a specific signal and is NEVER
// also checked against the generic groups (this is what stops "Golden
// Retriever" from being double-counted as generic "Retriever"). A component
// that matches no specific breed falls back to the generic groups, so a
// genuinely separate parent like "Shepherd" still contributes — just at its
// own lower confidence, not overriding any specific match. Every signal is
// deduped by (tier + matched breed phrase), so the same alias appearing
// twice in a breed string only ever counts once.
function collectBreedSheddingEvidence(breedText) {
  const { components, hasUnknownMixedComponent } = parseBreedComponents(breedText);
  if (components.length === 0) {
    return { matches: [], unresolvedComponents: [], hasUnknownMixedComponent };
  }

  const matches = [];
  const unresolvedComponents = [];
  const seenKeys = new Set();

  for (const component of components) {
    const specificForComponent = matchComponentTiers(component, SPECIFIC_BREED_SHEDDING_TIERS);
    const componentMatches =
      specificForComponent.length > 0
        ? specificForComponent
        : matchComponentTiers(component, GENERIC_BREED_GROUP_SHEDDING_TIERS);

    if (componentMatches.length === 0) unresolvedComponents.push(component);

    for (const match of componentMatches) {
      const key = `${match.level}:${match.confidence}:${match.matchedBreed}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      matches.push(match);
    }
  }

  return { matches, unresolvedComponents, hasUnknownMixedComponent };
}

function matchBreedTiers(breedText) {
  return collectBreedSheddingEvidence(breedText).matches;
}

// Combines every matched breed tier into a single shedding estimate. When
// every matched breed agrees on the same level, behavior is unchanged from
// the old first-match-wins logic (same level, confidence = the best
// evidence found). When matched breeds disagree, the level is a rank
// average (rounded) across every match — weighted by how many named breeds
// landed on each level, not just the two extremes — and confidence is
// reduced (averaged, then discounted) to reflect genuine uncertainty about
// which parent's coat genes actually dominate.
function combineShedding(matches) {
  if (matches.length === 0) return null;

  const distinctLevels = new Set(matches.map((m) => m.level));

  if (distinctLevels.size === 1) {
    const [level] = distinctLevels;
    const confidence = Math.max(...matches.map((m) => m.confidence));
    const names = [...new Set(matches.map((m) => m.matchedBreed))].join(", ");
    return {
      value: level,
      confidence,
      evidence:
        matches.length > 1
          ? `Breed text names multiple breeds (${names}) that agree on ${level} shedding.`
          : `Breed/coat type (${names}) — ${matches[0].label}.`,
    };
  }

  // Rank is weighted by each signal's fixed SIGNAL WEIGHT (specific breed =
  // 1.0, generic breed group = 0.5) — a structural statement about how much
  // a named breed vs. a broad breed-group label should count toward the
  // level decision, completely independent of confidence. Confidence is a
  // separate, flat (unweighted) average below: it represents how certain the
  // estimate is, not how much say a signal gets over the level itself.
  const signalWeightSum = matches.reduce((sum, m) => sum + m.signalWeight, 0);
  const weightedRank =
    signalWeightSum > 0
      ? matches.reduce((sum, m) => sum + SHEDDING_LEVEL_RANK[m.level] * m.signalWeight, 0) / signalWeightSum
      : matches.reduce((sum, m) => sum + SHEDDING_LEVEL_RANK[m.level], 0) / matches.length;
  const combinedLevel = SHEDDING_RANK_LEVEL[Math.round(weightedRank)] || "medium";
  const avgConfidence = matches.reduce((sum, m) => sum + m.confidence, 0) / matches.length;
  const combinedConfidence = Math.max(
    MIN_COMBINED_SHEDDING_CONFIDENCE,
    Math.round(avgConfidence * SHEDDING_CONFLICT_PENALTY * 100) / 100
  );
  const names = matches.map((m) => `${m.matchedBreed} (${m.level})`).join(", ");

  return {
    value: combinedLevel,
    confidence: combinedConfidence,
    evidence: `Breed text names multiple breeds with conflicting shedding tendencies (${names}); estimate is averaged across all named breeds and confidence is reduced accordingly.`,
  };
}

// Priority between specific breeds and generic groups is resolved per listed
// breed component inside matchBreedTiers() above (a component either names a
// specific breed, or — only if it doesn't — falls back to a generic group).
// A generic group can still end up alongside a specific breed here when they
// come from two DIFFERENT components (e.g. "Poodle / Shepherd Mix"), which is
// intentional: Shepherd there is a genuinely separate stated parent, not an
// alias of Poodle, so it should contribute its own (lower) signal rather
// than being silently dropped just because some other component was a
// specific breed.
function resolveBreedShedding(breed) {
  const { matches, unresolvedComponents, hasUnknownMixedComponent } =
    collectBreedSheddingEvidence(breed);
  const result = combineShedding(matches);
  if (!result) return null;

  if (unresolvedComponents.length > 0) {
    return {
      value: "unknown",
      confidence: 0,
      evidence: `Breed text includes unresolved component(s) (${unresolvedComponents.join(", ")}); recognized breed evidence was not allowed to dominate the mix.`,
    };
  }

  const mixedResult = hasUnknownMixedComponent
    ? {
        ...result,
        confidence: Math.min(result.confidence, 0.35),
        evidence: `${result.evidence} The listing also includes an unspecified mixed-breed component, so confidence is reduced.`,
      }
    : result;

  const coatLength = explicitCoatLength(breed);
  const shortCoatSignals = matches.filter((match) =>
    match.label.includes("short single-coat")
  );
  if (coatLength && coatLength !== "short" && shortCoatSignals.length > 0) {
    if (shortCoatSignals.length === matches.length) {
      return {
        value: "unknown",
        confidence: 0,
        evidence: `Listed ${coatLength} coat conflicts with the only available short-coat breed shedding estimate.`,
      };
    }
    return {
      ...mixedResult,
      confidence: Math.min(mixedResult.confidence, 0.35),
      evidence: `${mixedResult.evidence} Listed ${coatLength} coat conflicts with a short-coat component, so confidence is reduced.`,
    };
  }

  return mixedResult;
}

function poodleIdentity(breed) {
  const raw = String(breed || "").toLowerCase();
  const { components, hasUnknownMixedComponent } = parseBreedComponents(raw);
  const namesDoodle = /\b(?:goldendoodle|labradoodle|bernedoodle|aussiedoodle|sheepadoodle|cockapoo|cavapoo|maltipoo|schnoodle|doodle)\b/.test(raw);
  const poodleComponents = components.filter((component) => component.includes("poodle"));

  if (!namesDoodle && poodleComponents.length === 0) return null;

  const nonPoodleComponents = components.filter((component) => !component.includes("poodle"));
  return namesDoodle || nonPoodleComponents.length > 0 || hasUnknownMixedComponent
    ? "poodle_mix"
    : "poodle";
}

function lowSheddingCoatEvidence(description) {
  const text = String(description || "").toLowerCase();
  const match = text.match(/\b(curly|wool(?:ly)?|fleece(?:-type)?|continuously growing)\s+(?:type\s+)?coat\b/);
  return match?.[0] || null;
}

function resolvePoodleShedding(dogInput) {
  const identity = poodleIdentity(dogInput?.breed);
  if (!identity) return null;

  if (identity === "poodle") {
    return {
      value: "low",
      confidence: 0.82,
      evidence_basis: "breed_coat_inference",
      evidence: "Source breed identifies a Poodle; low shedding is a breed-based estimate, not a medical hypoallergenic guarantee.",
    };
  }

  const coatEvidence = lowSheddingCoatEvidence(dogInput?.description);
  if (coatEvidence) {
    return {
      value: "low",
      confidence: 0.72,
      evidence_basis: "breed_coat_inference",
      evidence: `Source identifies a Poodle mix and describes a ${coatEvidence}; low shedding remains an estimate because mixed coats vary.`,
    };
  }

  return {
    value: "unknown",
    confidence: 0,
    evidence_basis: "breed_coat_inference",
    evidence: "Source identifies a Poodle mix without dog-specific shedding or low-shedding coat evidence; mixed coats vary, so shedding remains unknown.",
  };
}

// Some imports (observed on DACC listings) append an explicit coat-length
// annotation directly onto the breed string, e.g. "Pit Bull Terrier / Mixed
// (medium coat)". That's dog-specific source data and should outrank a
// generic breed-name-family guess (a "pit bull" is usually short-coated, but
// this specific dog's own listing says otherwise).
function explicitCoatLength(breed) {
  const match = String(breed || "").toLowerCase().match(/\((short|medium|long)\s*coat\)/);
  return match ? match[1] : null;
}

function descriptionContradictsBreedSize(description) {
  const text = String(description || "").toLowerCase();
  if (!text) return false;

  return [
    "stay small",
    "staying small",
    "will be small",
    "expected to be small",
    "expected to stay small",
    "won't get much bigger",
    "wont get much bigger",
    "runt of the litter",
    "small breed",
    "toy breed",
    "teacup",
    "lap dog",
  ].some((phrase) => text.includes(phrase));
}

function inferExpectedAdultSizeForPuppy(dogInput) {
  // Only for puppies with a genuinely missing source size. A shelter/API size
  // of any value (including Small/Medium) is a confirmed field and must never
  // be second-guessed by a breed heuristic.
  if (dogInput.size) return null;

  if (!isClearlyPuppy({ ageYears: dogInput.age_years, ageText: dogInput.age_text })) {
    return null;
  }

  // A description that explicitly suggests a small adult size overrides the
  // breed heuristic below rather than risk guessing against the listing.
  if (descriptionContradictsBreedSize(dogInput.description)) return null;

  const breed = dogInput.breed;

  if (
    breedIncludesAny(breed, [
      "great pyrenees",
      "mastiff",
      "great dane",
      "saint bernard",
      "st. bernard",
      "newfoundland",
      "bernese mountain dog",
      "anatolian shepherd",
      "cane corso",
      "irish wolfhound",
    ])
  ) {
    return "X-Large";
  }

  if (
    breedIncludesAny(breed, [
      "labrador retriever",
      "golden retriever",
      "german shepherd",
      "siberian husky",
      "boxer",
      "pit bull terrier",
      "rottweiler",
      "standard poodle",
      "australian shepherd",
    ])
  ) {
    return "Large";
  }

  if (
    breedIncludesAny(breed, [
      "chihuahua",
      "yorkie",
      "yorkshire terrier",
      "maltese",
      "shih tzu",
      "dachshund",
      "toy poodle",
    ])
  ) {
    return "Small";
  }

  if (
    breedIncludesAny(breed, [
      "beagle",
      "cocker spaniel",
      "border collie",
      "australian cattle dog",
    ])
  ) {
    return "Medium";
  }

  return null;
}

function asDogInput(dog) {
  const descriptionParts = [
    dog.description,
    dog.placement_note,
    Array.isArray(dog.qualities) && dog.qualities.length
      ? `Qualities: ${JSON.stringify(dog.qualities)}`
      : "",
    Array.isArray(dog.play_styles) && dog.play_styles.length
      ? `Play styles: ${JSON.stringify(dog.play_styles)}`
      : "",
  ].filter(Boolean);

  return {
    id: dog.id,
    name: dog.name || null,
    breed: dog.breed || null,
    gender: dog.gender || null,
    age_years: dog.age_years ?? null,
    age_text: dog.age_text || null,
    size: dog.size || null,
    current_energy_level: dog.energy_level || dog.activity_level || null,

    // Preserve source booleans as tri-state values. Importers omit unavailable
    // source attributes, so null is unknown while true/false are both usable
    // confirmed inputs that the model must not contradict.
    current_good_with_kids: booleanOrNull(dog.good_with_kids),
    current_child_compatibility: resolveSourceChildCompatibility(dog),
    current_good_with_dogs: booleanOrNull(dog.good_with_dogs),
    current_good_with_cats: booleanOrNull(dog.good_with_cats),
    current_good_with_small_animals: booleanOrNull(dog.good_with_small_animals),
    current_potty_trained: booleanOrNull(dog.potty_trained),
    current_first_time_friendly: booleanOrNull(dog.first_time_friendly),
    current_hypoallergenic: booleanOrNull(dog.hypoallergenic),

    current_shedding_level: dog.shedding_level || null,
    current_grooming_level: dog.grooming_level || null,
    current_barking_level: dog.barking_level || null,
    current_max_alone_hours: dog.max_alone_hours ?? null,
    current_yard_required: dog.yard_required ?? null,
    current_fence_needs: dog.fence_needs || null,
    current_exercise_needs: dog.exercise_needs || null,
    current_obedience_training: dog.obedience_training || null,
    current_owner_experience: dog.owner_experience || null,
    shelter_name: dog.shelter_name || dog.shelters?.name || null,
    description: cleanText(descriptionParts.join("\n\n")),
  };
}

function buildPrompt(dogInput) {
  return `
You are helping structure dog adoption listing data for a dog matching website.

Extract likely matching traits from the provided dog listing.

Rules:
- Do not invent facts.
- If the listing does not mention something, use "unknown".
- If something is strongly implied but not guaranteed, use "likely".
- If something is somewhat implied or needs caveats, use "maybe".
- Existing structured booleans may be true or false. Missing/null means unknown.
- current_child_compatibility is normalized source evidence. "older_children_only" overrides a broad positive child boolean and must remain age-qualified.
- Never claim good_with_kids, good_with_cats, good_with_dogs, potty_trained, or first_time_friendly unless there is evidence from the structured fields or rescue-provided bio.
- Every trait object must include evidence_basis.
- Use "bio_explicit" only when explicit, dog-specific wording in this dog's rescue biography supports the value.
- Use "profile_inference" when the value relies primarily on breed, age, size, a general tendency, a default, another inferred trait, or broad profile synthesis.
- When the basis is ambiguous, use "profile_inference" or leave the value unknown. Never upgrade ambiguity to "bio_explicit".

Allowed values for boolean-like traits:
- "true" = directly stated or strongly confirmed by the rescue bio/structured field
- "likely" = strong bio evidence, but not worded as a formal guarantee
- "maybe" = some positive clue, caveat, slow intro, or limited exposure
- "false" = clearly not compatible or clearly not trained
- "unknown" = not enough info

Additional allowed soft compatibility values:
- "may_do_well" = explicitly conditional possibility, not a clean positive
- "selective" = dog-selective or requires compatible dogs/slow introductions
- "only_dog" = biography recommends or requires being the only dog; this remains soft biography evidence
- "older_children_only" = child compatibility is limited to older children

Allowed values for energy_level, exercise_needs, and training_needs:
- "low"
- "medium_low"
- "medium"
- "medium_high"
- "high"
- "unknown"

Allowed values for shedding_level:
- "low"
- "medium"
- "high"
- "unknown"

Allowed values for barking_level:
- "quiet" (rarely barks, described as quiet or a light barker)
- "some" (normal/alert barking, vocal, talks a lot, barks at the door or other dogs)
- "unknown"

Allowed values for grooming_level:
- "low" (short/wash-and-go coat, minimal grooming mentioned)
- "moderate" (regular brushing, double coat, seasonal blowout)
- "high" (needs regular professional grooming, high-maintenance coat, mats easily)
- "unknown"

Max alone hours:
- Use max_alone_hours_estimate.value only when the biography directly states a number/range of hours the dog can be left alone. For a stated range, use the lower end.
- Never convert qualitative comfort, distress, “normal workday,” or general independence wording into a precise number of hours. Keep the number null when the biography gives no duration.
- Use alone_time_observation for qualitative behavior. Distinguish general independence from an explicit claim about being comfortable alone, and distinguish both from a foster/staff observation of the dog actually being left alone.
- Use separation_concern or significant_distress only when the bio describes relevant alone-time behavior. Otherwise use unknown.
- Never estimate alone time from breed, age, energy, calmness, house training, crate training, independence stereotypes, or general temperament.
- alone_time_observation values: general_independence, alone_comfort_claim, observed_comfort, separation_concern, significant_distress, unknown.
- observed_comfort requires evidence the dog was actually left alone and the observation is attributed to a foster, shelter staff, or another direct observer. “Independent” or “settles well” without alone-time context is general_independence, not alone-time capacity.

Apartment suitability:
- Populate apartment_friendly only when the biography directly mentions apartments, shared-wall housing, a house-only requirement, or another explicit housing-type limitation.
- Yard requirements and yard preferences are a separate dimension and do not establish apartment suitability.
- Never infer apartment fit from yard wording, energy, size, walking preference, "homebody" language, or breed.

Compatibility extraction rules:
- Use "true" when the bio directly says the dog is good with, gets along with, loves, lived with, or does well with that group.
- Use "likely" when the bio gives strong positive evidence but not a formal guarantee.
- Use "may_do_well" when the bio describes conditional possibility with respectful interactions or limited exposure.
- Use "selective" for dog-selective wording, slow/proper introductions, or a specifically compatible dog.
- Use "only_dog" when the biography recommends or requires an only-dog home but this is not a structured source fact.
- Use "older_children_only" for age-specific child restrictions.
- Use "false" only when the bio clearly says no, not good with, cannot live with, chases aggressively, no kids, no cats, or no dogs.
- Use "unknown" when the group is not mentioned.

Kids examples:
- "good with kids", "kid-friendly", "loves kids", "lived with children" => good_with_kids true.
- "respectful interactions with kids", "gentle with children", "loves 10 month old twins", "met kids and did well" => good_with_kids likely.
- "met kids once", "may do well with respectful kids" => good_with_kids may_do_well.
- "no kids", "no children", "adult-only home", "not good with children" => good_with_kids false.
- "older children only", "older children or no children", "no young children", "teenagers only", "kids 12+" => good_with_kids older_children_only.
- "gentle with everyone", "sweet", "friendly", "loving", and "family dog" without child-specific wording => unknown.

Dogs examples:
- "good with dogs", "gets along with dogs", "does well with other dogs", "loves other dogs" => good_with_dogs true.
- "would love a dog companion", "needs a well-established dog", "enjoys the company of other dogs" => good_with_dogs likely.
- "dog selective", "does well with slow introductions", "proper introductions needed", "could live with a compatible low-energy dog" => good_with_dogs selective.
- "may do well with another dog" => good_with_dogs may_do_well.
- "best as the only dog", "must be the only dog", "only dog preferred" => good_with_dogs only_dog.
- "no other dogs", "does not like other dogs", "cannot live with dogs" => good_with_dogs false.

Cats examples:
- "lived with cats", "good with cats", "gets along with cats" => good_with_cats true.
- "has been around cats and did well" => good_with_cats likely.
- "does okay with cats but wants to chase", "may be okay with dog-savvy cats", "unknown with cats but may do well after slow introductions" => good_with_cats may_do_well.
- "cat-free home", "no cats", "cannot live with cats", "must not live with cats", "cats are not recommended", "not cat safe", "will chase cats" => good_with_cats false.

Potty training examples:
- "potty trained", "house trained", "fully housebroken" => potty_trained true.
- "mostly potty trained", "doing well with potty training" => potty_trained likely.
- "working on potty training" => potty_trained maybe.
- "not potty trained" => potty_trained false.
- Crate training, generic puppy/basic-command training, and unspecified "training in progress" are not potty-training evidence.
- Populate crate_trained only from crate-specific evidence and potty_trained only from house/potty/accident-specific evidence.
- Populate leash_trained only from leash-walking manners (for example, walks nicely on leash, pulls, or is learning leash manners). Leash reactivity alone is not evidence of leash training status.

Playfulness:
- Direct dog-specific wording such as "playful", "loves toys", "loves to play", "enjoys fetch", "enjoys tug", or "playful with people/dogs" supports playfulness true with bio_explicit provenance.
- Do not infer playfulness from puppy age, breed, friendliness, sweetness, or high energy alone.
- Ambiguous or absent play language must remain unknown.

First-time-friendly:
- First-time-friendly means likely manageable for someone who has never owned a dog before. It does not simply mean sweet, loving, gentle, or affectionate.
- Populate only when the bio explicitly mentions first-time/beginner owners or explicitly requires an experienced owner/handler.
- Friendly, trained, calm, young, old, easygoing, low-maintenance, or family-dog language alone is not first-time-owner evidence.
- Otherwise use unknown.

Other rules:
- Use description, breed, age_years, age_text, size, gender, activity_level, energy_level, qualities, and existing structured fields as evidence.
- Never overwrite or reinterpret confirmed shelter/API structured fields. Structured true fields are evidence; missing/null fields are unknown.
- Be conservative for compatibility fields like cats and kids. It is okay for good_with_cats and good_with_kids to stay unknown when there is no direct evidence.
- Never infer child, dog, cat, or small-animal safety from breed, age, size, or general tendencies. Small-animal compatibility requires a confirmed source value or explicit dog-specific biography evidence.
- Never infer aggression, reactivity, bite risk, a hard yard/fence requirement, or hypoallergenic status from breed, age, size, or general tendencies.
- needs_yard may describe a soft preference when the dog-specific bio supports one, but only confirmed source data or explicit requirement wording may support a hard requirement.
- Breed characteristics may influence only the existing permitted shedding/grooming inference. Never use breed to infer alone time, apartment fit, child/dog/cat/small-animal compatibility, or first-time-owner suitability.
- Estimate energy_level from activity_level/energy_level first when present, then from bio language. Do not leave energy unknown when there is clear activity or temperament evidence.
- Puppies and young dogs should usually be at least medium unless the bio says calm. Working, herding, sporting, hound, shepherd, lab, husky, and active breeds should usually be medium_high or high unless the bio says otherwise. Seniors should usually be low or medium_low unless the bio says energetic.
- Estimate shedding cautiously from breed/coat. A source-identified Poodle can support an estimated low-shedding value unless the source contradicts it. A Poodle mix/Doodle must stay unknown unless dog-specific coat or shedding evidence supports a value; never treat a Doodle as guaranteed non-shedding or hypoallergenic. Husky, German Shepherd, Golden Retriever, Labrador, Akita, and similar breeds are likely higher shedding. Unknown mixed breed should stay unknown unless breed or coat gives enough signal. Missing evidence must stay unknown rather than defaulting to medium.
- Estimate barking_level cautiously and mostly from direct bio language (vocal, talkative, alert barker, watchdog, quiet, rarely barks). Do not guess barking_level from breed alone; leave unknown when the bio gives no vocalization evidence.
- Estimate grooming_level from breed/coat type in the same cautious way as shedding. Poodle/Bichon/Maltese/Shih Tzu/Yorkie-type coats usually need high grooming despite low shedding. Double-coated breeds (Husky, German Shepherd, Golden Retriever, Akita, Great Pyrenees, Samoyed, Newfoundland, Bernese) usually need moderate grooming. Short-coated breeds (Pit Bull Terrier, Boxer, Chihuahua, Doberman, Greyhound) usually need low grooming. Leave unknown for unclear mixed breeds with no coat description.
- Estimate exercise_needs from energy, age, breed, and bio language.
- Estimate training_needs from training progress, manners, leash reactivity, anxiety/fear, puppy age, experienced-adopter language, and bio behavior needs. Avoid unknown unless there is no meaningful information.
- "research the breed before applying" should lower confidence and suggest review, but it should not erase specific compatibility evidence about kids, dogs, or cats.
- Do not include the dog's name in ideal_home_summary.
- If listing is generic, copied, mismatched, or too thin, make ideal_home_summary empty and set needs_human_review true.
- Return JSON only.

Return exactly this JSON shape:
{
  "energy_level": { "value": "unknown", "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "shedding_level": { "value": "unknown", "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "barking_level": { "value": "unknown", "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "grooming_level": { "value": "unknown", "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "good_with_kids": { "value": "unknown", "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "good_with_dogs": { "value": "unknown", "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "good_with_cats": { "value": "unknown", "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "good_with_small_animals": { "value": "unknown", "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "potty_trained": { "value": "unknown", "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "crate_trained": { "value": "unknown", "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "leash_trained": { "value": "unknown", "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "first_time_friendly": { "value": "unknown", "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "apartment_friendly": { "value": "unknown", "confidence": 0, "evidence": "" },
  "needs_yard": { "value": "unknown", "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "can_be_left_alone": { "value": "unknown", "confidence": 0, "evidence": "" },
  "max_alone_hours_estimate": { "value": null, "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "alone_time_observation": { "value": "unknown", "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "exercise_needs": { "value": "unknown", "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "training_needs": { "value": "unknown", "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "home_environment": { "value": "unknown", "confidence": 0, "evidence": "" },
  "affection_level": { "value": "unknown", "confidence": 0, "evidence": "" },
  "playfulness": { "value": "unknown", "confidence": 0, "evidence": "", "evidence_basis": "profile_inference" },
  "shyness": { "value": "unknown", "confidence": 0, "evidence": "" },
  "anxiety_or_fear": { "value": "unknown", "confidence": 0, "evidence": "" },
  "ideal_home_summary": "",
  "match_tags": [],
  "caution_notes": [],
  "overall_confidence": 0,
  "needs_human_review": false
}

Dog listing:
${JSON.stringify(dogInput, null, 2)}
`.trim();
}

function normalizeConfidence(value) {
  const n = Number(value || 0);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function normalizeTraitValue(value, fallbackValue = "unknown") {
  if (value === true) return "true";
  if (value === false) return "false";

  const raw = String(value ?? fallbackValue).trim().toLowerCase();

  if ([
    "true",
    "likely",
    "maybe",
    "may_do_well",
    "selective",
    "only_dog",
    "older_children_only",
    "false",
    "unknown",
  ].includes(raw)) return raw;

  // Some models accidentally use display-ish words.
  if (raw === "yes") return "true";
  if (raw === "most_likely" || raw === "most likely") return "likely";
  if (raw === "may_do_well" || raw === "may do well") return "maybe";
  if (raw === "no") return "false";

  return fallbackValue;
}

function normalizeEvidenceBasis(value) {
  if (["structured_source", "bio_explicit", "breed_coat_inference"].includes(value)) return value;
  return "profile_inference";
}

function normalizeUnknownMetadata(trait, { unknown = "unknown" } = {}) {
  const isUnknown = unknown === null ? trait.value === null : trait.value === unknown;
  if (!isUnknown) return trait;
  return { ...trait, confidence: 0 };
}

function normalizeTraitObject(obj, fallbackValue = "unknown") {
  if (!obj || typeof obj !== "object") {
    return { value: fallbackValue, confidence: 0, evidence: "", evidence_basis: "profile_inference" };
  }

  return normalizeUnknownMetadata({
    ...obj,
    value: normalizeTraitValue(obj.value, fallbackValue),
    confidence: normalizeConfidence(obj.confidence),
    evidence: typeof obj.evidence === "string" ? obj.evidence.slice(0, 280) : "",
    evidence_basis: normalizeEvidenceBasis(obj.evidence_basis),
  });
}

function normalizeEnergyLikeValue(value, fallbackValue = "unknown") {
  const raw = String(value ?? fallbackValue).trim().toLowerCase().replace(/\s+/g, "_").replace(/-/g, "_");
  if (!raw || raw === "unknown") return "unknown";

  if (["low", "medium_low", "medium", "medium_high", "high"].includes(raw)) return raw;
  if (["moderate", "average"].includes(raw)) return "medium";
  if (["moderately_low", "low_medium", "low_to_medium"].includes(raw)) return "medium_low";
  if (["moderately_high", "medium_to_high", "high_medium"].includes(raw)) return "medium_high";
  if (raw.includes("very_active") || raw.includes("very_high")) return "high";
  if (raw.includes("slightly_active")) return "medium_low";
  if (raw.includes("calm") || raw.includes("couch_potato")) return "low";
  if (raw.includes("moderate") || raw.includes("medium")) return "medium";
  if (raw.includes("high")) return "high";
  if (raw.includes("low")) return "low";

  return fallbackValue;
}

function normalizeEnergyLikeTraitObject(obj, fallbackValue = "unknown") {
  if (!obj || typeof obj !== "object") {
    return { value: fallbackValue, confidence: 0, evidence: "", evidence_basis: "profile_inference" };
  }

  return normalizeUnknownMetadata({
    ...obj,
    value: normalizeEnergyLikeValue(obj.value, fallbackValue),
    confidence: normalizeConfidence(obj.confidence),
    evidence: typeof obj.evidence === "string" ? obj.evidence.slice(0, 280) : "",
    evidence_basis: normalizeEvidenceBasis(obj.evidence_basis),
  });
}

function normalizeSheddingValue(value, fallbackValue = "unknown") {
  const raw = String(value ?? fallbackValue).trim().toLowerCase().replace(/\s+/g, "_").replace(/-/g, "_");
  if (!raw || raw === "unknown") return "unknown";
  if (["low", "medium", "high"].includes(raw)) return raw;
  if (raw === "minimal" || raw === "very_low") return "low";
  if (raw === "moderate" || raw === "average") return "medium";
  if (raw === "heavy" || raw === "very_high") return "high";
  return fallbackValue;
}

function normalizeSheddingTraitObject(obj, fallbackValue = "unknown") {
  if (!obj || typeof obj !== "object") {
    return { value: fallbackValue, confidence: 0, evidence: "", evidence_basis: "profile_inference" };
  }

  const evidence = typeof obj.evidence === "string" ? obj.evidence.slice(0, 280) : "";
  const confidence = normalizeConfidence(obj.confidence);
  const value = normalizeSheddingValue(obj.value, fallbackValue);
  if (value !== "unknown" && (!evidence.trim() || confidence <= 0)) {
    return { value: "unknown", confidence: 0, evidence: "", evidence_basis: "profile_inference" };
  }

  const normalized = normalizeUnknownMetadata({
    ...obj,
    value,
    confidence,
    evidence,
    evidence_basis: normalizeEvidenceBasis(obj.evidence_basis),
  });

  // A usable shedding estimate must identify an actual shedding/coat evidence
  // tier. General profile synthesis (including grooming difficulty by itself)
  // is not evidence of how much a dog sheds. Preserve the review evidence but
  // do not expose it as a matching-facing shedding answer.
  if (normalized.value !== "unknown" && normalized.evidence_basis === "profile_inference") {
    return { ...normalized, value: "unknown", confidence: 0 };
  }

  return normalized;
}

function normalizeBarkingValue(value, fallbackValue = "unknown") {
  const raw = String(value ?? fallbackValue).trim().toLowerCase().replace(/\s+/g, "_").replace(/-/g, "_");
  if (!raw || raw === "unknown") return "unknown";
  if (["quiet", "some"].includes(raw)) return raw;
  if (["low"].includes(raw)) return "quiet";
  if (["moderate", "medium", "high", "vocal", "frequent"].includes(raw)) return "some";
  return fallbackValue;
}

function normalizeBarkingTraitObject(obj, fallbackValue = "unknown") {
  if (!obj || typeof obj !== "object") {
    return { value: fallbackValue, confidence: 0, evidence: "", evidence_basis: "profile_inference" };
  }

  return normalizeUnknownMetadata({
    ...obj,
    value: normalizeBarkingValue(obj.value, fallbackValue),
    confidence: normalizeConfidence(obj.confidence),
    evidence: typeof obj.evidence === "string" ? obj.evidence.slice(0, 280) : "",
    evidence_basis: normalizeEvidenceBasis(obj.evidence_basis),
  });
}

function normalizeGroomingValue(value, fallbackValue = "unknown") {
  const raw = String(value ?? fallbackValue).trim().toLowerCase().replace(/\s+/g, "_").replace(/-/g, "_");
  if (!raw || raw === "unknown") return "unknown";
  if (["low", "moderate", "high"].includes(raw)) return raw;
  if (raw === "none" || raw === "minimal" || raw === "not_required") return "low";
  if (raw === "medium" || raw === "average") return "moderate";
  return fallbackValue;
}

function normalizeGroomingTraitObject(obj, fallbackValue = "unknown") {
  if (!obj || typeof obj !== "object") {
    return { value: fallbackValue, confidence: 0, evidence: "", evidence_basis: "profile_inference" };
  }

  return normalizeUnknownMetadata({
    ...obj,
    value: normalizeGroomingValue(obj.value, fallbackValue),
    confidence: normalizeConfidence(obj.confidence),
    evidence: typeof obj.evidence === "string" ? obj.evidence.slice(0, 280) : "",
    evidence_basis: normalizeEvidenceBasis(obj.evidence_basis),
  });
}

function normalizeNumericTraitObject(obj) {
  if (!obj || typeof obj !== "object") {
    return { value: null, confidence: 0, evidence: "", evidence_basis: "profile_inference" };
  }

  const n = Number(obj.value);

  return normalizeUnknownMetadata({
    ...obj,
    value: Number.isFinite(n) && n >= 0 ? n : null,
    confidence: normalizeConfidence(obj.confidence),
    evidence: typeof obj.evidence === "string" ? obj.evidence.slice(0, 280) : "",
    evidence_basis: normalizeEvidenceBasis(obj.evidence_basis),
  }, { unknown: null });
}

function normalizeAloneObservationObject(obj) {
  const allowed = new Set([
    "general_independence",
    "alone_comfort_claim",
    "observed_comfort",
    "separation_concern",
    "significant_distress",
  ]);
  const value = String(obj?.value || "unknown").trim().toLowerCase();
  const normalized = normalizeUnknownMetadata({
    ...(obj && typeof obj === "object" ? obj : {}),
    value: allowed.has(value) ? value : "unknown",
    confidence: normalizeConfidence(obj?.confidence),
    evidence: typeof obj?.evidence === "string" ? obj.evidence.slice(0, 280) : "",
    evidence_basis: normalizeEvidenceBasis(obj?.evidence_basis),
  });
  if (!allowed.has(value)) normalized.confidence = 0;
  return normalized;
}

function safeParseJson(text) {
  const raw = String(text || "").trim();

  try {
    return JSON.parse(raw);
  } catch {}

  const first = raw.indexOf("{");
  const last = raw.lastIndexOf("}");

  if (first >= 0 && last > first) {
    return JSON.parse(raw.slice(first, last + 1));
  }

  throw new Error(`Could not parse AI JSON: ${raw.slice(0, 300)}`);
}

function containsDifferentDogName(text, currentName) {
  const haystack = String(text || "").toLowerCase();
  const dogNameLower = String(currentName || "").toLowerCase();

  if (!haystack || !dogNameLower) return false;

  const knownNames = [
    "shelby",
    "sheba",
    "koda",
    "reyna",
    "blu",
    "ace",
    "zaria",
    "romeo",
    "louis",
    "monte",
    "cota",
    "penny",
    "stormi",
    "noelle",
    "artemis",
    "smokey",
  ];

  return knownNames.some((name) => {
    if (!name || name === dogNameLower) return false;
    return haystack.includes(`${name} is`) || haystack.includes(`${name}'s`);
  });
}

function normalizeAiTraits(parsed, dogInput) {
  const normalized = {
    energy_level: normalizeEnergyLikeTraitObject(parsed.energy_level),
    shedding_level: normalizeSheddingTraitObject(parsed.shedding_level),
    barking_level: normalizeBarkingTraitObject(parsed.barking_level),
    grooming_level: normalizeGroomingTraitObject(parsed.grooming_level),
    good_with_kids: normalizeTraitObject(parsed.good_with_kids),
    good_with_dogs: normalizeTraitObject(parsed.good_with_dogs),
    good_with_cats: normalizeTraitObject(parsed.good_with_cats),
    good_with_small_animals: normalizeTraitObject(parsed.good_with_small_animals),
    potty_trained: normalizeTraitObject(parsed.potty_trained),
    crate_trained: normalizeTraitObject(parsed.crate_trained),
    leash_trained: normalizeTraitObject(parsed.leash_trained),
    first_time_friendly: normalizeTraitObject(parsed.first_time_friendly),
    apartment_friendly: normalizeTraitObject(parsed.apartment_friendly),
    needs_yard: normalizeTraitObject(parsed.needs_yard),
    can_be_left_alone: normalizeTraitObject(parsed.can_be_left_alone),
    max_alone_hours_estimate: normalizeNumericTraitObject(parsed.max_alone_hours_estimate),
    alone_time_observation: normalizeAloneObservationObject(parsed.alone_time_observation),
    exercise_needs: normalizeEnergyLikeTraitObject(parsed.exercise_needs),
    training_needs: normalizeEnergyLikeTraitObject(parsed.training_needs),
    home_environment: normalizeTraitObject(parsed.home_environment),
    affection_level: normalizeTraitObject(parsed.affection_level),
    playfulness: normalizeTraitObject(parsed.playfulness),
    shyness: normalizeTraitObject(parsed.shyness),
    anxiety_or_fear: normalizeTraitObject(parsed.anxiety_or_fear),

    ideal_home_summary: cleanText(parsed.ideal_home_summary, 500),

    match_tags: Array.isArray(parsed.match_tags)
      ? parsed.match_tags.map((x) => cleanText(x, 60)).filter(Boolean).slice(0, 10)
      : [],

    caution_notes: Array.isArray(parsed.caution_notes)
      ? parsed.caution_notes.map((x) => cleanText(x, 160)).filter(Boolean).slice(0, 8)
      : [],

    overall_confidence: normalizeConfidence(parsed.overall_confidence),
    needs_human_review: Boolean(parsed.needs_human_review),

    source: {
      type: "ai_description_extraction",
      version: AI_ENRICHMENT_VERSION,
      model: MODEL,
      dog_id: dogInput.id,
      dog_name: dogInput.name,
      enriched_at: new Date().toISOString(),
    },
  };

  const bio = String(dogInput.description || "").toLowerCase();
  const description = String(dogInput.description || "");
  const descriptionLower = description.toLowerCase();

  function strengthenTraitFromBio(key, value, confidence, evidence) {
    const current = normalized[key] || { value: "unknown", confidence: 0, evidence: "" };
    const currentConfidence = Number(current.confidence || 0);
    const currentValue = normalizeTraitValue(current.value);

    if (
      currentValue === "true" &&
      currentConfidence >= confidence &&
      current.evidence_basis === "bio_explicit"
    ) return;
    if (
      currentValue === "false" &&
      currentConfidence >= confidence &&
      current.evidence_basis === "bio_explicit"
    ) return;

    const valueRank = { unknown: 0, maybe: 1, likely: 2, true: 3, false: 4 };
    const nextRank = valueRank[value] ?? 0;
    const currentRank = valueRank[currentValue] ?? 0;

    if (
      nextRank > currentRank ||
      confidence > currentConfidence ||
      current.evidence_basis !== "bio_explicit"
    ) {
      normalized[key] = {
        value,
        confidence: Math.max(currentConfidence, confidence),
        evidence,
        evidence_basis: "bio_explicit",
      };
    }
  }

  function includesAny(phrases) {
    return phrases.some((phrase) => bio.includes(phrase));
  }

  function hasPositiveOrConditionalChildEvidence() {
    const childTerm = "(?:kids?|kiddos?|children|toddlers?|infants?|teens?|teenagers?)";
    return new RegExp(
      `\\b(?:good|great|gentle|friendly|loving|affectionate|fine|okay|ok) (?:with|around) ${childTerm}\\b|` +
      `\\b(?:loves?|likes?|adores?|enjoys?) ${childTerm}\\b|` +
      `\\b(?:lives?|lived|raised|grew up) with ${childTerm}\\b|` +
      `\\b(?:does|did) well (?:with|around) ${childTerm}\\b|` +
      `\\b(?:met|meets?) ${childTerm}[^.!?]{0,50}\\b(?:did|does) well\\b|` +
      `\\b(?:may|might|could|would) (?:do|be) (?:well|good|fine|okay|ok) (?:with|around) ${childTerm}\\b|` +
      `\\brespectful interactions? with ${childTerm}\\b`
    ).test(bio);
  }

  function hasAgeSpecificChildRestriction() {
    return /\b(?:older|teenage)(?:,? mature)? (?:kids|children)(?: only| or no (?:kids|children)(?: at all)?)\b|\bteenagers? only\b|\bno young (?:kids|children)\b|\bno (?:kids|children) (?:under|younger than|below)\s*(?:\d+|[a-z-]+)\b|\b(?:kids|children) (?:ages? )?(?:1[0-9]|[6-9])\+(?: only)?/.test(bio);
  }

  function conditionalChildCompatibility() {
    if (hasAgeSpecificChildRestriction()) return "older_children_only";
    if (/\b(?:may|might|could) do well with (?:respectful |older )?(?:kids|children)\b|\b(?:kids|children) with (?:slow|proper) introductions?\b/.test(bio)) {
      return "may_do_well";
    }
    return null;
  }

  function conditionalDogCompatibility() {
    const onlyDogRecommendation = /\b(?:would prefer to be|prefers? to be|would do best as|best as|should be|needs? to be|must be) (?:the )?only (?:dog|pet)\b|\bonly dog (?:home|household|preferred|required)\b/.test(bio);
    const compatibleAlternative = /\bor as (?:the )?only dog\b|\bonly dog[^.!?]{0,100}\b(?:but|or|though|although)\b[^.!?]{0,40}\b(?:(?:could|can|may|might|would)[^.!?]{0,30}(?:share|live|do well)|sharing)\b|\bonly pet[^.!?]{0,100}\b(?:though|although|but) with (?:slow|proper) introductions?\b/.test(bio);
    if (onlyDogRecommendation && !compatibleAlternative) {
      return "only_dog";
    }
    if (/\b(?:dog selective|selective with dogs|dog reactive|slow introductions?|proper introductions?|patient introduction process|takes? time to warm up to (?:new )?(?:dogs|canine friends)|compatible (?:low[- ]energy )?dog|right canine companion|ideal canine companion|does well with (?:other )?dogs? as long as|share (?:her|his|their) (?:humans|home) with (?:the )?right (?:dog|canine companion)|can be (?:the )?only dog,? or (?:share|live))\b/.test(bio) || compatibleAlternative) {
      return "selective";
    }
    if (/\b(?:may|might|could) (?:do well|live) with (?:a |another |other )?(?:compatible )?(?:low[- ]energy )?dogs?\b|\bcan do well (?:in a home )?with (?:a |another )?(?:compatible )?(?:low[- ]energy )?dogs?\b/.test(bio)) {
      return "may_do_well";
    }
    return null;
  }

  function conditionalCatCompatibility() {
    if (/\b(?:may|might|could) (?:do well|live) with (?:dog[- ]savvy )?cats\b|\b(?:okay|ok) with (?:dog[- ]savvy )?cats (?:with|after) (?:slow|proper) introductions?\b|\bunknown with cats[^.!?]{0,80}(?:may|might|could) do well[^.!?]{0,40}(?:slow|proper) introductions?\b/.test(bio)) {
      return "may_do_well";
    }
    return null;
  }

  function hasExplicitCatExclusion() {
    return /\b(?:cat|feline)[- ]free (?:home|household)\b|\bno (?:cats?|felines?)\b|\bnot good with (?:cats?|felines?)\b|\bnot (?:cat|feline)[- ]safe\b|\b(?:cannot|can't|must not|should not) (?:live|be housed) with (?:other )?(?:cats?|felines?)\b|\b(?:cats?|felines?) (?:are|is) not recommended\b|\bnot recommended with (?:cats?|felines?)\b|\b(?:cat|feline) reactive\b|\bwill chase (?:cats?|felines?)\b/.test(bio);
  }

  function hasExplicitDogExclusion() {
    return /\b(?:dog|canine)[- ]free (?:home|household)\b|\bno other (?:dogs?|canines?)\b|\bno (?:dogs?|canines?)\b|\bnot good with (?:dogs?|canines?)\b|\b(?:cannot|can't|must not|should not) (?:live|be housed) with (?:other )?(?:dogs?|canines?)\b|\bnot recommended with (?:dogs?|canines?)\b|\b(?:dog|canine) aggressive\b/.test(bio);
  }

  function hasExplicitFirstTimeOwnerPositive() {
    return /\b(?:great|good|suitable|appropriate|recommended) (?:first dog )?for (?:a )?first[- ]time (?:dog )?owners?\b|\bfirst[- ]time (?:dog )?owner[- ]friendly\b|\bbeginner[- ]friendly\b/.test(bio);
  }

  function hasExplicitExperiencedOwnerRequirement() {
    return /\b(?:needs?|requires?|must have) (?:an? )?experienced (?:dog )?(?:owners?|handlers?|adopters?)\b|\bexperienced (?:dog )?(?:owners?|handlers?|adopters?) (?:is )?(?:required|preferred|recommended)\b|\b(?:not (?:appropriate|suitable|recommended)|not for) (?:a )?first[- ]time (?:dog )?owners?\b|\b(?:needs?|requires?) (?:prior )?breed experience\b|\bbreed experience (?:is )?(?:required|preferred|recommended)\b/.test(bio);
  }

  function hasPottyTrainingEvidence() {
    return /\b(?:potty|house)[- ]?train(?:ed|ing)?\b|\bhousebreak(?:ing|en)?\b|\bhousebroken\b|\bpee[- ]?pad train(?:ed|ing)?\b|\b(?:no|without|occasional|rare) accidents?\b|\baccidents? (?:in|inside|indoors|at home)\b/.test(bio);
  }

  function hasExplicitPlayfulnessEvidence() {
    if (/\bnot playful\b|\bdoes(?:n't| not) (?:like|enjoy) (?:to )?play\b/.test(bio)) return false;
    return /\bplayful\b|\bloves? (?:to )?play\b|\bloves? toys?\b|\bplays? with toys?\b|\benjoys? (?:playing|fetch|tug)\b|\bplays? fetch\b|\bplayful (?:personality|side|with)\b/.test(bio);
  }

  function hasContradictoryCatHousingEvidence() {
    const positive = /\b(?:good with|loves|lived with|does well with|gets along with) cats\b|\bcat[- ]friendly\b/.test(bio);
    const housingExclusion = /\ballergic to cats\b|\bcats?[^.!?]{0,50}\bhard pass\b/.test(bio);
    return positive && housingExclusion;
  }

  function hasUniversalChildExclusion() {
    return /\b(?:adult[- ]only (?:home|household)|(?:kid|child)[- ]free (?:home|household)|not good with (?:kids|children)|cannot live with (?:kids|children)|not recommended with (?:kids|children))\b/.test(bio) ||
      /(?:^|[.!?;]\s*|\b(?:requires?|needs?|must have|looking for)\s+(?:a\s+)?(?:home\s+with\s+)?)no (?:kids|children)\b/.test(bio);
  }

  function hasCatSpecificEvidence() {
    return /\b(cat|cats|kitten|kittens|kitty|kitties|feline)\b/.test(bio);
  }

  // A bare "dog"/"dogs" keyword check would fire on nearly every listing
  // (the profile itself is about a dog), so this specifically requires
  // language about OTHER dogs / multi-dog context rather than the word alone.
  function hasOtherDogSpecificEvidence() {
    return (
      includesAny([
        "other dog",
        "other dogs",
        "another dog",
        "dog friend",
        "dog companion",
        "dog park",
        "canine companion",
        "foster sibling",
        "foster siblings",
        "doggie friend",
        "housemate",
        "playmate",
        "well with dogs",
        "with other dogs",
        "around dogs",
        "around other dogs",
        "gets along with dogs",
        "good with dogs",
        "dog savvy",
        "dog-savvy",
      ]) || /\bsiblings?\b/.test(bio)
    );
  }

  function hasSmallAnimalSpecificEvidence() {
    return /\b(small animal|small animals|rabbit|rabbits|bunny|bunnies|guinea pig|guinea pigs|hamster|hamsters|ferret|ferrets|bird|birds)\b/.test(bio);
  }

  function hasExplicitNegativeEvidence(key) {
    if (key === "good_with_kids") {
      return hasUniversalChildExclusion() && !hasAgeSpecificChildRestriction();
    }
    if (key === "good_with_cats") return hasExplicitCatExclusion();
    if (key === "good_with_dogs") return hasExplicitDogExclusion();
    const phrasesByKey = {
      good_with_small_animals: [
        "no small animals",
        "not good with small animals",
        "cannot live with small animals",
        "not safe with small animals",
        "high prey drive",
      ],
      potty_trained: [
        "not potty trained",
        "not house trained",
        "not housebroken",
        "cannot be housebroken",
        "can't be housebroken",
      ],
    };

    return includesAny(phrasesByKey[key] || []);
  }

  // age_years is frequently null for listings that only give a free-text
  // age like "12 Years 1 Month" (common on DACC/rescue listings). Parse
  // that into a numeric age before falling back to literal word checks,
  // otherwise ageStage() below silently returns "unknown" for an
  // unambiguously senior dog, which then blocks every stage-gated
  // estimate (alone time, energy, first-time-friendly, etc.) from ever
  // firing for that dog.
  function ageYearsFromText(ageText) {
    const text = String(ageText || "").toLowerCase().trim();
    if (!text) return null;

    const yearMatch = text.match(/(\d+(?:\.\d+)?)\s*years?/);
    const monthMatch = text.match(/(\d+(?:\.\d+)?)\s*months?/);
    const weekMatch = text.match(/(\d+(?:\.\d+)?)\s*weeks?/);
    const dayMatch = text.match(/(\d+(?:\.\d+)?)\s*days?/);
    if (!yearMatch && !monthMatch && !weekMatch && !dayMatch) return null;

    const years = Number(yearMatch?.[1] || 0);
    const months = Number(monthMatch?.[1] || 0);
    const weeks = Number(weekMatch?.[1] || 0);
    const days = Number(dayMatch?.[1] || 0);
    return years + months / 12 + weeks / 52 + days / 365;
  }

  function ageStage() {
    // Number(null) coerces to 0, which is finite — without the explicit
    // null/undefined check below, every dog with a missing age_years
    // would read as "0 years old" and be miscategorized as a puppy.
    const n = Number(dogInput.age_years);
    if (dogInput.age_years !== null && dogInput.age_years !== undefined && Number.isFinite(n)) {
      if (n < 1.5) return "puppy";
      if (n < 3) return "young";
      if (n >= 7) return "senior";
      return "adult";
    }

    const parsedYears = ageYearsFromText(dogInput.age_text);
    if (parsedYears !== null) {
      if (parsedYears < 1.5) return "puppy";
      if (parsedYears < 3) return "young";
      if (parsedYears >= 7) return "senior";
      return "adult";
    }

    const text = String(dogInput.age_text || "").toLowerCase();
    if (text.includes("puppy")) return "puppy";
    if (text.includes("young")) return "young";
    if (text.includes("senior")) return "senior";
    if (text.includes("adult")) return "adult";
    return "unknown";
  }

  function isWorkingHerdingSportingBreed() {
    return breedIncludesAny(dogInput.breed, [
      "australian cattle dog",
      "australian shepherd",
      "belgian malinois",
      "border collie",
      "cattle dog",
      "collie",
      "german shepherd",
      "shepherd",
      "husky",
      "siberian husky",
      "akita",
      "retriever",
      "labrador",
      "golden",
      "pointer",
      "hound",
      "coonhound",
      "beagle",
      "weimaraner",
      "vizsla",
      "terrier",
    ]);
  }

  function hasMildManageableNeeds() {
    return includesAny([
      "timid but gentle",
      "shy but sweet",
      "shy at first",
      "needs patience",
      "patient adopter",
      "slow introductions",
      "slow intro",
      "needs time to warm up",
      "warms up",
      "cautious with new people",
      "wary of new people",
      "working on manners",
      "working on leash manners",
      "young dog",
      "moderate energy",
      "medium energy",
      "older kids",
      "older children",
      "calmer home",
      "quiet home",
      "specific home",
      "medical needs",
      "manageable medical",
      "not good with dogs",
      "not good with cats",
      "no cats",
      "some separation",
    ]);
  }

  function hasEasyStableSignals() {
    return includesAny([
      "easygoing",
      "easy going",
      "easy dog",
      "manageable",
      "good houseguest",
      "stable",
      "gentle",
      "calm",
      "laid back",
      "laid-back",
      "affectionate",
      "friendly",
      "good family dog",
      "great family dog",
      "perfect family dog",
      "crate trained",
      "crate-trained",
      "potty trained",
      "house trained",
      "housebroken",
      "walks well",
      "walks nicely",
      "good on leash",
      "knows basic commands",
      "knows commands",
      "good with dogs",
      "good with cats",
      "good with kids",
      "loves people",
      "people friendly",
    ]);
  }

  function setEnergy(value, confidence, evidence, force = false, evidenceBasis = "profile_inference") {
    const normalizedValue = normalizeEnergyLikeValue(value);
    if (!ENERGY_VALUES.has(normalizedValue) || normalizedValue === "unknown") return;

    const currentConfidence = Number(normalized.energy_level?.confidence || 0);
    const currentValue = normalizeEnergyLikeValue(normalized.energy_level?.value);

    if (!force && currentValue === normalizedValue && currentConfidence >= confidence) return;
    if (!force && currentValue !== "unknown" && currentValue !== normalizedValue && currentConfidence > confidence) return;

    normalized.energy_level = {
      value: normalizedValue,
      confidence: force ? confidence : Math.max(currentConfidence, confidence),
      evidence,
      evidence_basis: normalizeEvidenceBasis(evidenceBasis),
    };
  }

  function setEnergyLikeTrait(key, value, confidence, evidence, force = false, evidenceBasis = "profile_inference") {
    const normalizedValue = normalizeEnergyLikeValue(value);
    if (!ENERGY_VALUES.has(normalizedValue) || normalizedValue === "unknown") return;

    const currentConfidence = Number(normalized[key]?.confidence || 0);
    const currentValue = normalizeEnergyLikeValue(normalized[key]?.value);

    if (!force && currentValue === normalizedValue && currentConfidence >= confidence) return;
    if (!force && currentValue !== "unknown" && currentValue !== normalizedValue && currentConfidence > confidence) return;

    normalized[key] = {
      value: normalizedValue,
      confidence: force ? confidence : Math.max(currentConfidence, confidence),
      evidence,
      evidence_basis: normalizeEvidenceBasis(evidenceBasis),
    };
  }

  function setShedding(value, confidence, evidence, force = false, evidenceBasis = "profile_inference") {
    const normalizedValue = normalizeSheddingValue(value);
    if (!SHEDDING_VALUES.has(normalizedValue) || normalizedValue === "unknown") return;

    const currentConfidence = Number(normalized.shedding_level?.confidence || 0);
    const currentValue = normalizeSheddingValue(normalized.shedding_level?.value);

    if (!force && currentValue === normalizedValue && currentConfidence >= confidence) return;
    if (!force && currentValue !== "unknown" && currentValue !== normalizedValue && currentConfidence > confidence) return;

    normalized.shedding_level = {
      value: normalizedValue,
      confidence: force ? confidence : Math.max(currentConfidence, confidence),
      evidence,
      evidence_basis: normalizeEvidenceBasis(evidenceBasis),
    };
  }

  function setBarking(value, confidence, evidence, force = false, evidenceBasis = "profile_inference") {
    const normalizedValue = normalizeBarkingValue(value);
    if (!BARKING_VALUES.has(normalizedValue) || normalizedValue === "unknown") return;

    const currentConfidence = Number(normalized.barking_level?.confidence || 0);
    const currentValue = normalizeBarkingValue(normalized.barking_level?.value);

    if (!force && currentValue === normalizedValue && currentConfidence >= confidence) return;
    if (!force && currentValue !== "unknown" && currentValue !== normalizedValue && currentConfidence > confidence) return;

    normalized.barking_level = {
      value: normalizedValue,
      confidence: force ? confidence : Math.max(currentConfidence, confidence),
      evidence,
      evidence_basis: normalizeEvidenceBasis(evidenceBasis),
    };
  }

  function setGrooming(value, confidence, evidence, force = false, evidenceBasis = "profile_inference") {
    const normalizedValue = normalizeGroomingValue(value);
    if (!GROOMING_VALUES.has(normalizedValue) || normalizedValue === "unknown") return;

    const currentConfidence = Number(normalized.grooming_level?.confidence || 0);
    const currentValue = normalizeGroomingValue(normalized.grooming_level?.value);

    if (!force && currentValue === normalizedValue && currentConfidence >= confidence) return;
    if (!force && currentValue !== "unknown" && currentValue !== normalizedValue && currentConfidence > confidence) return;

    normalized.grooming_level = {
      value: normalizedValue,
      confidence: force ? confidence : Math.max(currentConfidence, confidence),
      evidence,
      evidence_basis: normalizeEvidenceBasis(evidenceBasis),
    };
  }

  function setTraitFromBio(key, value, confidence, evidence, evidenceBasis = "bio_explicit") {
    normalized[key] = {
      value,
      confidence,
      evidence,
      evidence_basis: normalizeEvidenceBasis(evidenceBasis),
    };
  }

  function setNumericTraitFromBio(key, value, confidence, evidence, evidenceBasis = "profile_inference") {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return;

    normalized[key] = {
      value: n,
      confidence,
      evidence,
      evidence_basis: normalizeEvidenceBasis(evidenceBasis),
    };
  }

  const existingEnergy = normalizeEnergyLikeValue(dogInput.current_energy_level);
  const aiEnergy = normalizeEnergyLikeValue(normalized.energy_level?.value);
  const stage = ageStage();

  if (aiEnergy === "unknown") {
    normalized.energy_level = {
      value: "unknown",
      confidence: 0,
      evidence: normalized.energy_level?.evidence || "",
      evidence_basis: "profile_inference",
    };
  }

  if (existingEnergy !== "unknown") {
    setEnergy(
      existingEnergy,
      0.82,
      `Existing structured energy level is ${existingEnergy}.`
    );
    setEnergyLikeTrait(
      "exercise_needs",
      existingEnergy,
      0.72,
      `Exercise needs inferred from structured energy level ${existingEnergy}.`
    );
  }

  normalized.first_time_friendly = {
    value: "unknown",
    confidence: 0,
    evidence: "No explicit first-time-owner evidence.",
    evidence_basis: "profile_inference",
  };

  if (
    includesAny([
      "very energetic",
      "high energy",
      "higher energy",
      "lots of energy",
      "lot of energy",
      "tons of energy",
      "full of energy",
      "very active",
      "needs lots of exercise",
      "needs a lot of exercise",
      "needs plenty of exercise",
    ])
  ) {
    setEnergy("high", 0.92, "Bio clearly describes high energy or high exercise needs.", true, "bio_explicit");
    setEnergyLikeTrait("exercise_needs", "high", 0.9, "Bio clearly describes high exercise needs.", true, "bio_explicit");
  } else if (
    includesAny([
      "medium high energy",
      "medium-high energy",
      "active dog",
      "active girl",
      "active boy",
      "adventure buddy",
      "running buddy",
      "hiking buddy",
    ])
  ) {
    setEnergy("medium_high", 0.84, "Bio describes an active dog with above-average exercise needs.", true, "bio_explicit");
    setEnergyLikeTrait("exercise_needs", "medium_high", 0.84, "Bio describes an active lifestyle fit.", true, "bio_explicit");
  } else if (
    includesAny([
      "moderate energy",
      "medium energy",
      "moderately active",
      "moderate exercise",
      "regular walks",
      "daily walks",
    ])
  ) {
    setEnergy("medium", 0.86, "Bio clearly describes moderate energy or regular exercise needs.", true, "bio_explicit");
    setEnergyLikeTrait("exercise_needs", "medium", 0.8, "Bio describes regular exercise needs.", true, "bio_explicit");
  } else if (
    includesAny([
      "medium low energy",
      "medium-low energy",
      "lower energy",
      "lower-energy",
      "short walks",
      "easy walks",
    ])
  ) {
    setEnergy("medium_low", 0.78, "Bio suggests lower-to-moderate energy.", true, "bio_explicit");
    setEnergyLikeTrait("exercise_needs", "medium_low", 0.74, "Bio suggests lower-to-moderate exercise needs.", true, "bio_explicit");
  } else if (
    includesAny([
      "low energy",
      "very chill",
      "laid back",
      "laid-back",
      "calm dog",
      "calm girl",
      "calm boy",
      "couch potato",
      "quiet and calm",
      "leisurely strolls",
      "short leisurely strolls",
    ])
  ) {
    setEnergy("low", 0.88, "Bio clearly describes low energy or a calm lifestyle.", true, "bio_explicit");
    setEnergyLikeTrait("exercise_needs", "low", 0.82, "Bio clearly describes low exercise needs or a calm lifestyle.", true, "bio_explicit");
  }

  if (normalizeEnergyLikeValue(normalized.energy_level?.value) === "unknown") {
    if (stage === "puppy") {
      setEnergy("medium_high", 0.64, "Puppy age gives an estimate of above-average energy unless the bio says calm.");
      setEnergyLikeTrait("exercise_needs", "medium_high", 0.6, "Puppy age suggests regular exercise and enrichment needs.");
      setEnergyLikeTrait("training_needs", "medium_high", 0.68, "Puppy age suggests extra training and structure.");
      normalized.needs_human_review = true;
    } else if (stage === "young") {
      setEnergy("medium", 0.56, "Young adult age gives a moderate baseline energy estimate.");
      setEnergyLikeTrait("exercise_needs", "medium", 0.54, "Young adult age suggests at least moderate exercise needs.");
    } else if (stage === "senior" || includesAny(["senior", "older dog", "older girl", "older boy"])) {
      setEnergy("medium_low", 0.62, "Senior/older-dog language gives a lower-energy estimate unless the bio says otherwise.");
      setEnergyLikeTrait("exercise_needs", "medium_low", 0.58, "Senior/older-dog language suggests lower-to-moderate exercise needs.");
    } else if (isWorkingHerdingSportingBreed()) {
      setEnergy("medium_high", 0.6, "Breed group commonly needs above-average activity.");
      setEnergyLikeTrait("exercise_needs", "medium_high", 0.62, "Working, herding, sporting, hound, or terrier breed type suggests above-average exercise needs.");
    } else if (dogInput.size || dogInput.breed || dogInput.description) {
      setEnergy("medium", 0.48, "Basic age, breed, size, or bio context supports a moderate default energy estimate.");
      setEnergyLikeTrait("exercise_needs", "medium", 0.46, "Basic profile context supports a moderate default exercise estimate.");
    }
  }

  if (normalizeEnergyLikeValue(normalized.exercise_needs?.value) === "unknown") {
    const energyValue = normalizeEnergyLikeValue(normalized.energy_level?.value);
    if (energyValue !== "unknown") {
      setEnergyLikeTrait("exercise_needs", energyValue, 0.56, `Exercise needs inferred from energy level ${energyValue}.`);
    } else if (isWorkingHerdingSportingBreed()) {
      setEnergyLikeTrait("exercise_needs", "medium_high", 0.6, "Breed group commonly needs regular exercise and enrichment.");
    } else if (stage === "senior") {
      setEnergyLikeTrait("exercise_needs", "medium_low", 0.54, "Senior age suggests lower-to-moderate exercise needs.");
    } else if (stage !== "unknown") {
      setEnergyLikeTrait("exercise_needs", "medium", 0.48, "Age gives a moderate exercise-needs baseline.");
    }
  }

  const breedText = String(dogInput.breed || "").toLowerCase();
  const mixedOrUnclearBreed = /\bmix|mixed|unknown\b/.test(breedText);

  const existingShedding = normalizeSheddingValue(dogInput.current_shedding_level);
  if (existingShedding !== "unknown") {
    setShedding(
      existingShedding,
      1,
      `Existing structured shedding level is ${existingShedding}.`,
      true,
      "structured_source"
    );
  } else if (
    includesAny([
      "low shedding",
      "low-shedding",
      "minimal shedding",
      "non-shedding",
      "non shedding",
      "doesn't shed",
      "does not shed",
    ])
  ) {
    setShedding("low", 0.94, "Bio directly describes low shedding.", true, "bio_explicit");
  } else if (
    includesAny(["high shedding", "heavy shedding", "sheds a lot", "double coat", "blowing coat"])
  ) {
    setShedding("high", 0.94, "Bio directly describes high shedding or a double coat.", true, "bio_explicit");
  } else if (includesAny(["moderate shedding", "average shedding", "sheds moderately"])) {
    setShedding("medium", 0.92, "Bio directly describes moderate shedding.", true, "bio_explicit");
  } else if (resolvePoodleShedding(dogInput)) {
    const poodleShedding = resolvePoodleShedding(dogInput);
    normalized.shedding_level = {
      value: poodleShedding.value,
      confidence: poodleShedding.confidence,
      evidence: poodleShedding.evidence,
      evidence_basis: poodleShedding.evidence_basis,
    };
  } else {
    // Coat length alone never determines shedding. It is used only to reject or
    // discount a breed rule whose stated premise is a short single coat when this
    // specific listing says medium/long coat. See resolveBreedShedding().
    const breedShedding = resolveBreedShedding(dogInput.breed);
    if (breedShedding) {
      normalized.shedding_level = {
        value: breedShedding.value,
        confidence: breedShedding.confidence,
        evidence: breedShedding.evidence,
        evidence_basis: "breed_coat_inference",
      };
    } else if (
      normalizeSheddingValue(normalized.shedding_level?.value) !== "unknown" ||
      normalized.shedding_level?.evidence_basis === "breed_coat_inference"
    ) {
      normalized.shedding_level = {
        value: "unknown",
        confidence: 0,
        evidence: "Available breed and coat evidence does not support a reliable shedding estimate.",
        evidence_basis: "breed_coat_inference",
      };
    }
  }

  if (dogInput.current_barking_level) {
    setBarking(dogInput.current_barking_level, 0.84, `Existing structured barking level is ${dogInput.current_barking_level}.`);
  }

  normalized.apartment_friendly = {
    value: "unknown",
    confidence: 0,
    evidence: "No direct housing-type evidence.",
    evidence_basis: "profile_inference",
  };

  if (
    includesAny([
      "rarely barks",
      "doesn't bark much",
      "does not bark much",
      "quiet dog",
      "not a barker",
      "minimal barking",
      "not much of a barker",
    ])
  ) {
    setBarking("quiet", 0.8, "Bio directly describes quiet or minimal barking.", true, "bio_explicit");
  } else if (
    includesAny([
      "very vocal",
      "talks a lot",
      "loves to bark",
      "alert barker",
      "good watchdog",
      "barks at",
      "barky",
    ])
  ) {
    setBarking("some", 0.78, "Bio directly describes vocal or alert-barking behavior.", true, "bio_explicit");
  }
  // No breed-based fallback for barking: vocalization varies too much within
  // breeds to estimate responsibly without direct bio evidence.

  if (dogInput.current_grooming_level) {
    setGrooming(dogInput.current_grooming_level, 0.84, `Existing structured grooming level is ${dogInput.current_grooming_level}.`);
  }

  if (
    includesAny(["low maintenance coat", "low-maintenance coat", "wash and go", "minimal grooming"])
  ) {
    setGrooming("low", 0.8, "Bio directly describes a low-maintenance coat.", true, "bio_explicit");
  } else if (
    includesAny(["needs regular grooming", "requires professional grooming", "high maintenance coat", "high-maintenance coat", "mats easily", "needs regular brushing"])
  ) {
    setGrooming("high", 0.8, "Bio directly describes a high-maintenance coat or grooming need.", true, "bio_explicit");
  } else if (
    normalizeGroomingValue(normalized.grooming_level?.value) === "unknown" &&
    explicitCoatLength(dogInput.breed) === "short"
  ) {
    setGrooming("low", 0.68, "Listing explicitly states a short coat.");
  } else if (
    normalizeGroomingValue(normalized.grooming_level?.value) === "unknown" &&
    explicitCoatLength(dogInput.breed) === "medium"
  ) {
    setGrooming("moderate", 0.66, "Listing explicitly states a medium coat.");
  } else if (
    normalizeGroomingValue(normalized.grooming_level?.value) === "unknown" &&
    explicitCoatLength(dogInput.breed) === "long"
  ) {
    setGrooming("high", 0.66, "Listing explicitly states a long coat.");
  } else if (
    normalizeGroomingValue(normalized.grooming_level?.value) === "unknown" &&
    breedIncludesAny(dogInput.breed, ["poodle", "bichon", "maltese", "shih tzu", "yorkshire terrier", "yorkie"])
  ) {
    setGrooming("high", mixedOrUnclearBreed ? 0.5 : 0.64, "Poodle/Bichon-type coat commonly needs frequent professional grooming despite low shedding.");
  } else if (
    normalizeGroomingValue(normalized.grooming_level?.value) === "unknown" &&
    breedIncludesAny(dogInput.breed, ["husky", "german shepherd", "golden retriever", "akita", "great pyrenees", "samoyed", "bernese", "newfoundland"])
  ) {
    setGrooming("moderate", 0.6, "Double-coated breed type commonly needs regular brushing.");
  } else if (
    normalizeGroomingValue(normalized.grooming_level?.value) === "unknown" &&
    breedIncludesAny(dogInput.breed, ["pit bull", "boxer", "chihuahua", "doberman", "greyhound"])
  ) {
    setGrooming("low", 0.58, "Short-coated breed type gives a cautious low grooming estimate.");
  }

  if (
    includesAny([
      "crate trained",
      "crate-trained",
      "sleeps in her crate",
      "sleeps in his crate",
      "loves her crate",
      "loves his crate",
      "security of my crate",
    ])
  ) {
    setTraitFromBio("crate_trained", "true", 0.88, "Bio directly describes crate training.");
  }

  if (includesAny([
    "walks nicely on leash",
    "walks well on leash",
    "good on leash",
    "loose leash walking",
    "great leash manners",
    "good leash manners",
  ])) {
    setTraitFromBio("leash_trained", "true", 0.84, "Bio directly describes positive leash-walking manners.");
  } else if (includesAny([
    "working on leash manners",
    "learning leash manners",
    "needs leash work",
    "pulls on leash",
    "pulls on the leash",
  ])) {
    setTraitFromBio("leash_trained", "maybe", 0.78, "Bio directly describes leash-manners training in progress or pulling; confirm the current behavior.");
  }

  if (hasExplicitPlayfulnessEvidence()) {
    strengthenTraitFromBio(
      "playfulness",
      "true",
      0.88,
      "Bio directly describes playful behavior or enjoyment of play or toys."
    );
  }

  if (hasExplicitFirstTimeOwnerPositive()) {
    setTraitFromBio(
      "first_time_friendly",
      "true",
      0.84,
      "Bio directly suggests the dog may be manageable for a first-time owner."
    );
  }

  if (
    includesAny([
      "not apartment friendly",
      "not apartment-friendly",
      "not suitable for an apartment",
      "not suitable for apartments",
      "no apartments",
      "house only",
      "house required",
      "requires a house",
      "must have a house",
      "single-family home required",
      "single family home required",
    ])
  ) {
    setTraitFromBio(
      "apartment_friendly",
      "false",
      0.9,
      "Bio directly states an apartment or housing-type restriction."
    );
  }

  if (
    includesAny([
      "apartment friendly",
      "apartment-friendly",
      "great fit for a shared wall",
      "shared wall situation",
      "good apartment dog",
      "apartment or townhome",
      "apartment or townhouse",
    ])
  ) {
    setTraitFromBio(
      "apartment_friendly",
      "true",
      0.86,
      "Bio directly describes apartment or shared-wall suitability."
    );
  }

  if (
    includesAny([
      "needs a fenced yard",
      "requires a fenced yard",
      "fenced yard required",
      "must have a fenced yard",
      "secure fenced yard",
    ])
  ) {
    setTraitFromBio("needs_yard", "true", 0.9, "Bio clearly says a fenced yard is needed.");
  } else if (
    includesAny([
      "would love a fenced yard",
      "would do best with a fenced yard",
      "yard to run",
      "room to run",
    ])
  ) {
    setTraitFromBio("needs_yard", "likely", 0.74, "Bio suggests a yard would be a strong fit.");
  }

  // Ignore statements about other dogs or a previous era of this dog's life.
  const aloneEvidenceDescriptionLower = descriptionLower
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !/\b(?:other dogs?|another dog|previous dog|former dog|used to|previously|in the past|years ago|when (?:he|she|they) were younger|at (?:his|her|their) previous home|before (?:coming to )?(?:the )?shelter|before adoption)\b/i.test(sentence))
    .join(" ");
  const aloneDurationValues = [];
  const explicitAlonePatterns = [
    /\b(?:left|be left|stay|be) alone (?:for |up to |no more than |longer than )?(\d+(?:\.\d+)?)(?:\s*(?:-|to)\s*(\d+(?:\.\d+)?))?\s*hours?\b/i,
    /\b(\d+(?:\.\d+)?)(?:\s*(?:-|to)\s*(\d+(?:\.\d+)?))?\s*hours?\s+(?:alone|by (?:himself|herself|themselves))\b/i,
  ];
  for (const sentence of aloneEvidenceDescriptionLower.split(/(?<=[.!?])\s+/)) {
    const limit = sentence.match(/\b(?:cannot|can't|shouldn't|should not|unable to|not able to)\b[^.!?]{0,100}\b(?:be )?left alone\b[^.!?]{0,60}\b(?:no more than|more than|longer than|over|up to)\s+(\d+(?:\.\d+)?)\s*hours?\b/i);
    if (limit) {
      aloneDurationValues.push(Number(limit[1]));
      continue;
    }
    if (/\b(?:cannot|can't|shouldn't|should not|unable to|not able to)\b[^.!?]{0,100}\b(?:be )?left alone\b/i.test(sentence)) continue;
    const match = explicitAlonePatterns.map((pattern) => sentence.match(pattern)).find(Boolean);
    if (match) {
      const first = Number(match[1] || match[3]);
      const second = match[2] || match[4];
      if (first > 0) aloneDurationValues.push(second ? Math.min(first, Number(second)) : first);
    }
  }
  const distinctAloneDurations = [...new Set(aloneDurationValues)];
  const hasConflictingAloneDurations = distinctAloneDurations.length > 1;
  const explicitAloneHours = hasConflictingAloneDurations ? null : distinctAloneDurations[0] ?? null;
  const includesAloneEvidence = (phrases) => phrases.some((phrase) => aloneEvidenceDescriptionLower.includes(phrase));
  const hasMildAloneConcern = includesAloneEvidence([
    "mild separation anxiety",
    "some separation anxiety",
    "mild separation concerns",
    "some separation concerns",
    "prefers someone home",
    "prefers people home",
    "would prefer someone home",
    "does best when someone is home",
    "still learning to be alone",
    "working on alone time",
    "adjusting to alone time",
    "distress when left alone",
    "distress when you leave",
    "distress when her owner leaves",
    "distress when his owner leaves",
    "cries when left alone",
    "whines when left alone",
  ]);

  const hasExplicitSevereAloneConcern = includesAloneEvidence([
      "severe separation anxiety",
      "panic when left alone",
      "panics when left alone",
      "destructive when left alone",
      "destroys things when alone",
      "cannot be left alone",
      "can't be left alone",
      "should not be left alone long",
      "shouldn't be left alone long",
      "needs someone home at all times",
    ]) ||
    (!hasMildAloneConcern &&
      includesAloneEvidence([
        "separation anxiety",
        "anxious when left alone",
        "does not like to be left alone",
        "doesn't like to be left alone",
      ]));

  // A foster or shelter's own day-to-day observation is more trustworthy
  // than generic bio-writer prose, so alone-time evidence attributed to one
  // gets a confidence bump below rather than being scored differently.
  const hasFosterObservation = includesAloneEvidence([
    "foster observed",
    "foster noticed",
    "shelter staff observed",
    "staff observed",
    "foster reports",
    "foster says",
    "her foster says",
    "his foster says",
    "their foster says",
    "according to her foster",
    "according to his foster",
    "according to their foster",
    "foster family reports",
    "foster family says",
    "foster mom says",
    "foster dad says",
    "in her foster home",
    "in his foster home",
    "in their foster home",
    "shelter staff report",
    "according to shelter staff",
    "according to staff",
  ]);

  const hasSevereAloneConcern = hasExplicitSevereAloneConcern;

  const hasStrongWorkdayEvidence =
    !hasSevereAloneConcern &&
    !hasMildAloneConcern &&
    includesAloneEvidence([
      "handles alone time beautifully",
      "comfortable alone",
      "does well alone",
      "fine when left alone",
      "settles well alone",
      "comfortable for a full workday",
      "normal workday",
      "full workday",
      "eight hours alone",
      "8 hours alone",
    ]);
  const hasObservedAloneComfort = hasFosterObservation && (
    /\b(?:left alone|alone time|alone)\b[^.!?]{0,100}\b(?:settle[ds]?|comfortable|calm|no distress|did well|fine)\b/.test(aloneEvidenceDescriptionLower) ||
    /\b(?:settle[ds]?|comfortable|calm|no distress|did well|fine)\b[^.!?]{0,100}\b(?:left alone|alone time|alone)\b/.test(aloneEvidenceDescriptionLower)
  );

  const setAloneObservation = (value, confidence, evidence) => {
    normalized.alone_time_observation = {
      value,
      confidence,
      evidence,
      evidence_basis: "bio_explicit",
    };
  };
  if (hasExplicitSevereAloneConcern) {
    setAloneObservation("significant_distress", hasFosterObservation ? 0.9 : 0.84, "Bio describes significant distress when left alone.");
  } else if (hasMildAloneConcern) {
    setAloneObservation("separation_concern", hasFosterObservation ? 0.82 : 0.72, "Bio describes separation-related concerns or adjustment support.");
  } else if (!hasConflictingAloneDurations && (hasObservedAloneComfort || (hasFosterObservation && hasStrongWorkdayEvidence))) {
    setAloneObservation("observed_comfort", 0.86, "Foster or shelter observation describes comfort when actually left alone.");
  } else if (!hasConflictingAloneDurations && hasStrongWorkdayEvidence) {
    setAloneObservation("alone_comfort_claim", 0.7, "Bio claims the dog is comfortable alone but does not identify a direct observation.");
  } else if (!hasConflictingAloneDurations && /\b(?:independent|settles on (?:his|her|their) own|entertains (?:himself|herself|themselves))\b/.test(aloneEvidenceDescriptionLower)) {
    setAloneObservation("general_independence", 0.55, "Bio describes general independence, not observed alone-time capacity.");
  }

  if (hasExplicitSevereAloneConcern || hasMildAloneConcern) {
    setTraitFromBio(
      "anxiety_or_fear",
      hasExplicitSevereAloneConcern ? "true" : "likely",
      hasExplicitSevereAloneConcern ? 0.88 : 0.66,
      hasExplicitSevereAloneConcern
        ? "Bio describes significant alone-time distress or support needs."
        : "Bio describes mild alone-time or adjustment concerns."
    );
  }

  normalized.can_be_left_alone = {
    value: "unknown",
    confidence: 0,
    evidence: "No direct alone-time evidence.",
    evidence_basis: "profile_inference",
  };

  if (!hasConflictingAloneDurations && (hasStrongWorkdayEvidence || hasObservedAloneComfort || (explicitAloneHours && !hasMildAloneConcern && !hasExplicitSevereAloneConcern))) {
    setTraitFromBio(
      "can_be_left_alone",
      "true",
      0.84,
      explicitAloneHours
        ? "Bio directly states an alone-time duration."
        : "Bio gives a qualitative claim that the dog settles comfortably alone."
    );
  } else if (hasExplicitSevereAloneConcern) {
    setTraitFromBio("can_be_left_alone", "false", 0.88, "Bio explicitly says the dog cannot be left alone or becomes distressed when alone.");
  }

  // ---- Max alone-time estimate ----
  // Recompute alone time from direct evidence instead of preserving a model guess.
  normalized.max_alone_hours_estimate = {
    value: null,
    confidence: 0,
    evidence: "Not enough supported alone-time evidence.",
    evidence_basis: "profile_inference",
  };

  if (dogInput.current_max_alone_hours !== null && dogInput.current_max_alone_hours !== undefined) {
    setNumericTraitFromBio(
      "max_alone_hours_estimate",
      dogInput.current_max_alone_hours,
      0.9,
      `Existing structured max alone hours is ${dogInput.current_max_alone_hours}.`,
      "structured_source"
    );
  } else if (explicitAloneHours) {
    setNumericTraitFromBio(
      "max_alone_hours_estimate",
      explicitAloneHours,
      hasFosterObservation ? 0.88 : 0.82,
      "Bio explicitly states how many hours the dog can be left alone.",
      "bio_explicit"
    );
  }

  if (
    includesAny([
      "needs training",
      "needs basic training",
      "working on manners",
      "working on leash manners",
      "needs leash work",
      "leash reactive",
      "severe leash",
      "not potty trained",
      "not house trained",
      "not housebroken",
      "escape artist",
      "resource guarding",
      "under-socialized",
      "undersocialized",
      "fearful",
      "very fearful",
      "timid",
      "needs an experienced adopter",
      "experienced adopter",
    ])
  ) {
    setEnergyLikeTrait(
      "training_needs",
      "medium_high",
      0.82,
      "Bio describes training needs or experienced-adopter support.",
      true,
      "bio_explicit"
    );
  } else if (
    includesAny([
      "well trained",
      "good manners",
      "bestest manners",
      "knows basic commands",
      "knows commands",
      "eager to please",
      "walks well",
      "walks nicely",
      "good on leash",
      "crate trained",
      "crate-trained",
      "house trained",
      "housebroken",
      "potty trained",
    ])
  ) {
    setEnergyLikeTrait(
      "training_needs",
      "medium_low",
      0.7,
      "Bio suggests some training foundation is already present.",
      true,
      "bio_explicit"
    );
  }

  if (normalizeEnergyLikeValue(normalized.training_needs?.value) === "unknown") {
    if (stage === "puppy") {
      setEnergyLikeTrait("training_needs", "medium_high", 0.68, "Puppy age suggests higher training and structure needs.");
    } else if (hasMildManageableNeeds()) {
      setEnergyLikeTrait("training_needs", "medium", 0.6, "Bio describes manageable needs that still call for training support.");
    } else if (hasEasyStableSignals() || stage === "senior" || stage === "adult") {
      setEnergyLikeTrait("training_needs", "medium_low", 0.56, "Stable temperament, age, or foundation skills suggest lower training needs.");
    } else if (dogInput.breed || dogInput.size || dogInput.description) {
      setEnergyLikeTrait("training_needs", "medium", 0.46, "Basic profile context supports a moderate training-needs baseline.");
    }
  }

  if (hasExplicitExperiencedOwnerRequirement()) {
    setTraitFromBio(
      "first_time_friendly",
      "false",
      0.9,
      "Bio clearly asks for an experienced adopter or says the dog is not for a first-time owner."
    );
  }

  // Kids: positive exposure from the rescue bio should not stay Unknown.
  if (
    includesAny([
      "good with kids",
      "kid-friendly",
      "kid friendly",
      "loves kids",
      "loves children",
      "lived with children",
      "lived with kids",
      "great with kids",
      "great with children",
      "wonderful with kids",
      "wonderful with children",
    ])
  ) {
    strengthenTraitFromBio(
      "good_with_kids",
      "true",
      0.88,
      "Bio directly describes positive compatibility with kids."
    );
  } else if (
    includesAny([
      "respectful interactions with kids",
      "respectful interactions with children",
      "gentle with kids",
      "gentle with children",
      "10 month old twins",
      "10-month-old twins",
      "twins she recently met",
      "children she recently met",
      "kids she recently met",
      "loves a couple of 10 month old twins",
    ])
  ) {
    strengthenTraitFromBio(
      "good_with_kids",
      "likely",
      0.78,
      "Bio describes strong positive kid exposure or respectful interactions."
    );
  } else if (
    includesAny([
      "met kids",
      "met children",
      "did well with kids",
      "did well with children",
      "may do well with kids",
      "may do well with children",
    ])
  ) {
    strengthenTraitFromBio(
      "good_with_kids",
      "maybe",
      0.68,
      "Bio describes some positive kid exposure."
    );
  }

  // Dogs: positive companion/social wording should become useful.
  if (
    includesAny([
      "good with dogs",
      "gets along with dogs",
      "gets along wonderfully with other dogs",
      "does well with other dogs",
      "loves other dogs",
      "dog friendly",
      "dog-friendly",
      "friendly with dogs",
      "lived with dogs",
    ])
  ) {
    strengthenTraitFromBio(
      "good_with_dogs",
      "true",
      0.88,
      "Bio directly describes positive compatibility with dogs."
    );
  } else if (
    includesAny([
      "would love a dog companion",
      "dog companion",
      "well-established dog",
      "well established dog",
      "company of other dogs",
      "enjoys the company of other dogs",
      "needs a well-established dog",
      "needs a well established dog",
    ])
  ) {
    strengthenTraitFromBio(
      "good_with_dogs",
      "likely",
      0.78,
      "Bio strongly suggests a compatible dog companion may be beneficial."
    );
  } else if (
    includesAny([
      "proper and slow introduction",
      "slow introductions",
      "slow intro",
      "foster sister",
      "another dog",
      "with other dogs",
      "may do well with dogs",
    ])
  ) {
    strengthenTraitFromBio(
      "good_with_dogs",
      "maybe",
      0.68,
      "Bio describes possible dog compatibility with caveats or introductions."
    );
  }

  // Cats: direct lived-with/gets-along wording should become useful.
  if (
    includesAny([
      "good with cats",
      "gets along with cats",
      "cat friendly",
      "cat-friendly",
      "lived with cats",
      "lives with cats",
      "wonderful with cats",
      "even cats",
    ])
  ) {
    strengthenTraitFromBio(
      "good_with_cats",
      "true",
      0.88,
      "Bio directly describes positive compatibility with cats."
    );
  } else if (
    includesAny([
      "has been around cats and did well",
      "does ok with the kitties",
      "does okay with the kitties",
      "does ok with cats",
      "does okay with cats",
      "dog-savvy cats",
      "cat-savvy",
      "wants to chase",
    ])
  ) {
    strengthenTraitFromBio(
      "good_with_cats",
      "maybe",
      0.65,
      "Bio suggests possible cat compatibility with caveats."
    );
  }

  // Potty training.
  if (
    !includesAny([
      "mostly potty trained",
      "mostly house trained",
      "mostly housetrained",
      "doing well with potty training",
      "doing well with house training",
      "almost potty trained",
      "occasional accidents",
    ]) &&
    includesAny([
      "fully potty trained",
      "potty trained",
      "house trained",
      "housebroken",
      "pee pad trained",
    ])
  ) {
    strengthenTraitFromBio(
      "potty_trained",
      "true",
      0.9,
      "Bio directly describes potty or house training."
    );
  } else if (
    includesAny([
      "mostly potty trained",
      "mostly house trained",
      "mostly housetrained",
      "doing well with potty training",
      "doing well with house training",
      "almost potty trained",
      "occasional accidents",
    ])
  ) {
    strengthenTraitFromBio(
      "potty_trained",
      "likely",
      0.78,
      "Bio suggests potty training is mostly established."
    );
  } else if (
    includesAny([
      "working on potty training",
      "working on house training",
      "learning potty training",
      "learning house training",
      "needs help with potty training",
    ])
  ) {
    strengthenTraitFromBio(
      "potty_trained",
      "maybe",
      0.6,
      "Bio says potty training is still in progress."
    );
  }

  // Direct negative phrases override maybe/likely/unknown.
  const childConditionalState = conditionalChildCompatibility();
  const dogConditionalState = conditionalDogCompatibility();
  const catConditionalState = conditionalCatCompatibility();

  if (childConditionalState) {
    normalized.good_with_kids = {
      value: childConditionalState,
      confidence: childConditionalState === "older_children_only" ? 0.92 : 0.78,
      evidence: childConditionalState === "older_children_only"
        ? "Bio limits compatibility to older children."
        : "Bio describes conditional child compatibility.",
      evidence_basis: "bio_explicit",
    };
  }

  if (dogConditionalState) {
    normalized.good_with_dogs = {
      value: dogConditionalState,
      confidence: dogConditionalState === "only_dog" ? 0.9 : dogConditionalState === "selective" ? 0.86 : 0.8,
      evidence: dogConditionalState === "only_dog"
        ? "Bio recommends or requires an only-dog home."
        : dogConditionalState === "selective"
          ? "Bio describes selective dog compatibility or required introductions."
          : "Bio describes conditional dog compatibility.",
      evidence_basis: "bio_explicit",
    };
  }

  if (hasContradictoryCatHousingEvidence()) {
    normalized.good_with_cats = {
      value: "unknown",
      confidence: 0,
      evidence: "Bio contains positive cat behavior and a separate cat-housing exclusion; this requires human review.",
      evidence_basis: "bio_explicit",
    };
    normalized.needs_human_review = true;
  } else if (catConditionalState) {
    normalized.good_with_cats = {
      value: catConditionalState,
      confidence: 0.78,
      evidence: "Bio describes conditional cat compatibility.",
      evidence_basis: "bio_explicit",
    };
  }

  if (hasUniversalChildExclusion() && !hasAgeSpecificChildRestriction()) {
    normalized.good_with_kids = {
      value: "false",
      confidence: 0.9,
      evidence: "Bio clearly indicates the dog should not live with kids.",
      evidence_basis: "bio_explicit",
    };
  }

  if (!dogConditionalState && hasExplicitDogExclusion()) {
    normalized.good_with_dogs = {
      value: "false",
      confidence: 0.9,
      evidence: "Bio clearly indicates the dog should not live with other dogs.",
      evidence_basis: "bio_explicit",
    };
  }

  if (hasExplicitCatExclusion()) {
    normalized.good_with_cats = {
      value: "false",
      confidence: 0.9,
      evidence: "Bio clearly indicates the dog should not live with cats.",
      evidence_basis: "bio_explicit",
    };
  }

  if (includesAny(["not potty trained", "not house trained", "not housebroken"])) {
    normalized.potty_trained = {
      value: "false",
      confidence: 0.9,
      evidence: "Bio clearly says the dog is not potty trained.",
      evidence_basis: "bio_explicit",
    };
  }

  // Re-apply confirmed source fields after model/bio interpretation so an AI
  // value cannot contradict source data. Mirrored values retain their actual
  // structured-source provenance.
  if (existingEnergy !== "unknown") {
    setEnergy(existingEnergy, 0.9, `Existing structured energy level is ${existingEnergy}.`, true, "structured_source");
  }

  const existingExercise = normalizeEnergyLikeValue(dogInput.current_exercise_needs);
  if (existingExercise !== "unknown") {
    setEnergyLikeTrait(
      "exercise_needs",
      existingExercise,
      0.9,
      `Existing structured exercise needs are ${dogInput.current_exercise_needs}.`,
      true,
      "structured_source"
    );
  }

  const obedience = String(dogInput.current_obedience_training || "").toLowerCase();
  const existingTraining =
    /needs? training|untrained/.test(obedience)
      ? "medium_high"
      : /well trained|advanced training/.test(obedience)
        ? "low"
        : /basic training|some training/.test(obedience)
          ? "medium_low"
          : "unknown";
  if (existingTraining !== "unknown") {
    setEnergyLikeTrait(
      "training_needs",
      existingTraining,
      0.9,
      `Existing structured obedience training is ${dogInput.current_obedience_training}.`,
      true,
      "structured_source"
    );
  }

  if (existingShedding !== "unknown") {
    setShedding(existingShedding, 1, `Existing structured shedding level is ${existingShedding}.`, true, "structured_source");
  }

  if (dogInput.current_barking_level) {
    setBarking(
      dogInput.current_barking_level,
      0.9,
      `Existing structured barking level is ${dogInput.current_barking_level}.`,
      true,
      "structured_source"
    );
  }

  if (dogInput.current_grooming_level) {
    setGrooming(
      dogInput.current_grooming_level,
      0.9,
      `Existing structured grooming level is ${dogInput.current_grooming_level}.`,
      true,
      "structured_source"
    );
  }

  const fenceNeeds = String(dogInput.current_fence_needs || "").toLowerCase().trim();
  const explicitFenceRequirement =
    Boolean(fenceNeeds) && !/\b(no|none|not required|optional|unknown)\b/.test(fenceNeeds);
  if (dogInput.current_yard_required === true || explicitFenceRequirement) {
    setTraitFromBio(
      "needs_yard",
      "true",
      0.95,
      explicitFenceRequirement
        ? `Existing structured fence requirement is ${dogInput.current_fence_needs}.`
        : "Existing structured data requires yard access.",
      "structured_source"
    );
  } else if (dogInput.current_yard_required === false) {
    setTraitFromBio(
      "needs_yard",
      "false",
      0.95,
      "Existing structured data says a yard is not required.",
      "structured_source"
    );
  }

  const ownerExperience = String(dogInput.current_owner_experience || "").toLowerCase();
  if (/experienced|advanced|breed experience/.test(ownerExperience)) {
    setTraitFromBio(
      "first_time_friendly",
      "false",
      0.9,
      `Existing structured owner-experience guidance is ${dogInput.current_owner_experience}.`,
      "structured_source"
    );
  }

  // Re-apply confirmed tri-state source booleans. Their separate structured
  // columns remain the Tier A facts; these mirrored ai_traits values only
  // prevent generated bio interpretations from contradicting those facts.
  for (const [key, sourceValue] of [
    ["good_with_dogs", dogInput.current_good_with_dogs],
    ["good_with_cats", dogInput.current_good_with_cats],
    ["good_with_small_animals", dogInput.current_good_with_small_animals],
    ["potty_trained", dogInput.current_potty_trained],
    ["first_time_friendly", dogInput.current_first_time_friendly],
  ]) {
    if (sourceValue === true || sourceValue === false) {
      setTraitFromBio(
        key,
        sourceValue ? "true" : "false",
        0.95,
        `Existing structured source data says ${key} is ${sourceValue}.`,
        "structured_source"
      );
    }
  }

  if (dogInput.current_child_compatibility !== "unknown") {
    const sourceValue = dogInput.current_child_compatibility;
    setTraitFromBio(
      "good_with_kids",
      sourceValue === "yes" ? "true" : sourceValue === "no" ? "false" : "older_children_only",
      0.95,
      sourceValue === "older_children_only"
        ? "Source qualities limit compatibility to older children."
        : `Existing structured source data says child compatibility is ${sourceValue}.`,
      "structured_source"
    );
  }

  let kidsValue = String(normalized.good_with_kids?.value || "").toLowerCase();

  const childEvidenceAvailable =
    ["yes", "older_children_only"].includes(dogInput.current_child_compatibility) ||
    hasPositiveOrConditionalChildEvidence();

  if (
    dogInput.current_child_compatibility === "unknown" &&
    hasAgeSpecificChildRestriction()
  ) {
    normalized.good_with_kids = {
      value: "older_children_only",
      confidence: 0.92,
      evidence: "Age-specific child guidance was preserved as conditional compatibility.",
      evidence_basis: "bio_explicit",
    };
    kidsValue = "older_children_only";
  }

  if (
    ["true", "likely", "maybe"].includes(kidsValue) &&
    !childEvidenceAvailable
  ) {
    normalized.good_with_kids = {
      value: "unknown",
      confidence: 0,
      evidence: "Generic family language was not treated as child-specific kid compatibility evidence.",
      evidence_basis: "profile_inference",
    };
  }

  const catsValue = String(normalized.good_with_cats?.value || "").toLowerCase();

  const catEvidenceAvailable =
    dogInput.current_good_with_cats === true || hasCatSpecificEvidence();

  if (
    ["true", "likely", "maybe"].includes(catsValue) &&
    !catEvidenceAvailable
  ) {
    normalized.good_with_cats = {
      value: "unknown",
      confidence: 0,
      evidence: "Generic sociability language was not treated as cat-specific compatibility evidence.",
      evidence_basis: "profile_inference",
    };
  }

  const dogsValue = String(normalized.good_with_dogs?.value || "").toLowerCase();

  const dogEvidenceAvailable =
    dogInput.current_good_with_dogs === true || hasOtherDogSpecificEvidence();

  if (
    ["true", "likely", "maybe"].includes(dogsValue) &&
    !dogEvidenceAvailable
  ) {
    normalized.good_with_dogs = {
      value: "unknown",
      confidence: 0,
      evidence: "Generic sociability language was not treated as other-dog-specific compatibility evidence.",
      evidence_basis: "profile_inference",
    };
  }

  const smallAnimalsValue = String(normalized.good_with_small_animals?.value || "").toLowerCase();
  const smallAnimalEvidenceAvailable =
    dogInput.current_good_with_small_animals === true || hasSmallAnimalSpecificEvidence();

  if (["true", "likely", "maybe"].includes(smallAnimalsValue) && !smallAnimalEvidenceAvailable) {
    normalized.good_with_small_animals = {
      value: "unknown",
      confidence: 0,
      evidence: "General profile context was not treated as small-animal compatibility evidence.",
      evidence_basis: "profile_inference",
    };
  }

  const pottyValue = String(normalized.potty_trained?.value || "").toLowerCase();
  if (
    dogInput.current_potty_trained === null &&
    ["true", "likely", "maybe", "may_do_well"].includes(pottyValue) &&
    !hasPottyTrainingEvidence()
  ) {
    normalized.potty_trained = {
      value: "unknown",
      confidence: 0,
      evidence: "Crate, command, puppy, or generic training language was not treated as potty-training evidence.",
      evidence_basis: "profile_inference",
    };
  }

  const isThinListing = description.length < 70;
  const looksGeneric =
    descriptionLower.includes("great addition to any family") &&
    descriptionLower.includes("please do research on the breed");

  const mismatchedName =
    containsDifferentDogName(description, dogInput.name) ||
    containsDifferentDogName(normalized.ideal_home_summary, dogInput.name);

  if (isThinListing || looksGeneric) {
    normalized.needs_human_review = true;
    normalized.ideal_home_summary = "";
    normalized.caution_notes = [
      looksGeneric
        ? "Listing is generic and includes breed-research caution, so AI traits should be reviewed."
        : "Listing has limited description text, so AI trait extraction may be incomplete.",
      ...normalized.caution_notes,
    ].slice(0, 8);
    normalized.overall_confidence = Math.min(normalized.overall_confidence, 0.55);
  }

  if (mismatchedName) {
    normalized.needs_human_review = true;
    normalized.ideal_home_summary = "";
    normalized.caution_notes = [
      "Listing may mention a different dog name, so AI summary was removed and this needs review.",
      ...normalized.caution_notes,
    ].slice(0, 8);
    normalized.overall_confidence = Math.min(normalized.overall_confidence, 0.45);
  }

  if (normalized.overall_confidence <= 0) {
    const traitConfidences = [
      normalized.energy_level,
      normalized.shedding_level,
      normalized.good_with_kids,
      normalized.good_with_dogs,
      normalized.good_with_cats,
      normalized.potty_trained,
      normalized.first_time_friendly,
      normalized.max_alone_hours_estimate,
      normalized.exercise_needs,
      normalized.training_needs,
    ]
      .map((trait) => normalizeConfidence(trait?.confidence))
      .filter((confidence) => confidence > 0);

    normalized.overall_confidence = traitConfidences.length
      ? Math.min(0.85, traitConfidences.reduce((sum, value) => sum + value, 0) / traitConfidences.length)
      : 0.3;
  }

  // Extra safety: never allow false compatibility from weak evidence.
  for (const key of [
    "potty_trained",
    "good_with_kids",
    "good_with_dogs",
    "good_with_cats",
    "good_with_small_animals",
  ]) {
    const trait = normalized[key];
    const value = String(trait?.value || "").toLowerCase();

    const confirmedFalseByKey = {
      potty_trained: dogInput.current_potty_trained === false,
      good_with_kids: dogInput.current_child_compatibility === "no",
      good_with_dogs: dogInput.current_good_with_dogs === false,
      good_with_cats: dogInput.current_good_with_cats === false,
      good_with_small_animals: dogInput.current_good_with_small_animals === false,
    };

    if (value === "false" && !confirmedFalseByKey[key] && !hasExplicitNegativeEvidence(key)) {
      normalized[key] = {
        value: "unknown",
        confidence: 0,
        evidence: "False was not treated as supported because the dog-specific listing does not explicitly say this.",
        evidence_basis: "profile_inference",
      };
    }
  }

  return normalized;
}

function traitToBioValue(trait) {
  const value = normalizeTraitValue(trait?.value, "unknown");
  const confidence = normalizeConfidence(trait?.confidence);

  if (value === "true") return "yes";
  if (value === "likely") return confidence >= 0.5 ? "most_likely" : "unknown";
  if (["maybe", "may_do_well"].includes(value)) return confidence >= 0.45 ? "may_do_well" : "unknown";
  if (value === "selective") return confidence >= 0.45 ? "selective" : "unknown";
  if (value === "only_dog") return confidence >= 0.45 ? "only_dog" : "unknown";
  if (value === "older_children_only") return confidence >= 0.45 ? "older_children_only" : "unknown";
  if (value === "false") return "no";

  return "unknown";
}

function safeBioValue(value) {
  return BIO_VALUES.has(value) ? value : "unknown";
}

function safeCompatibilityBioValue(value, allowedValues) {
  return allowedValues.has(value) ? value : "unknown";
}

function safeEnergyValue(value) {
  const normalized = normalizeEnergyLikeValue(value);
  return ENERGY_VALUES.has(normalized) ? normalized : "unknown";
}

function safeSheddingValue(value) {
  const normalized = normalizeSheddingValue(value);
  return SHEDDING_VALUES.has(normalized) ? normalized : "unknown";
}

const BIO_FIELD_LABELS = {
  bio_good_with_kids: "good with kids",
  bio_good_with_dogs: "good with dogs",
  bio_good_with_cats: "good with cats",
  bio_potty_trained: "potty trained",
  bio_energy_level: "energy",
  bio_exercise_needs: "exercise needs",
  bio_training_needs: "trainability",
  bio_shedding_level: "shedding",
  bio_barking_level: "barking",
  bio_grooming_level: "grooming",
  bio_max_alone_hours: "alone time",
};

function bioFieldLabel(key) {
  return BIO_FIELD_LABELS[key] || key;
}

function safeBarkingValue(value) {
  const normalized = normalizeBarkingValue(value);
  return BARKING_VALUES.has(normalized) ? normalized : "unknown";
}

function safeGroomingValue(value) {
  const normalized = normalizeGroomingValue(value);
  return GROOMING_VALUES.has(normalized) ? normalized : "unknown";
}

function normalizeAloneHours(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.max(1, Math.min(8, Math.round(n)));
}

function aloneHoursLabel(hours) {
  const n = normalizeAloneHours(hours);
  if (!n) return "unknown";
  if (n <= 2) return "1-2";
  if (n <= 4) return "3-4";
  if (n <= 6) return "5-6";
  return "7-8";
}

function buildBioColumns(aiTraits, inferredAdultSize) {
  const aloneHours = normalizeAloneHours(aiTraits.max_alone_hours_estimate?.value);
  const aloneLabel = aloneHoursLabel(aloneHours);

  return {
    bio_good_with_kids: safeCompatibilityBioValue(traitToBioValue(aiTraits.good_with_kids), KIDS_BIO_VALUES),
    bio_good_with_dogs: safeCompatibilityBioValue(traitToBioValue(aiTraits.good_with_dogs), DOGS_BIO_VALUES),
    bio_good_with_cats: safeCompatibilityBioValue(traitToBioValue(aiTraits.good_with_cats), CATS_BIO_VALUES),
    bio_first_time_friendly: safeBioValue(traitToBioValue(aiTraits.first_time_friendly)),
    bio_potty_trained: safeBioValue(traitToBioValue(aiTraits.potty_trained)),
    bio_energy_level: safeEnergyValue(aiTraits.energy_level?.value),
    bio_shedding_level: safeSheddingValue(aiTraits.shedding_level?.value),
    bio_max_alone_hours: aloneHours,
    bio_max_alone_hours_label: ALONE_HOURS_LABELS.has(aloneLabel) ? aloneLabel : "unknown",
    bio_exercise_needs: safeEnergyValue(aiTraits.exercise_needs?.value),
    bio_training_needs: safeEnergyValue(aiTraits.training_needs?.value),
    bio_barking_level: safeBarkingValue(aiTraits.barking_level?.value),
    bio_grooming_level: safeGroomingValue(aiTraits.grooming_level?.value),
    // Breed/age-based estimate for puppies with no confirmed source size.
    // Never set when a source size exists (see inferExpectedAdultSizeForPuppy).
    bio_size: inferredAdultSize || null,
    bio_traits_source: "ai_bio_extraction",
    bio_traits_updated_at: new Date().toISOString(),
  };
}

function hasManualBioProvenance(dog) {
  const source = String(dog?.bio_traits_source || "").replace(/[_-]+/g, " ");
  return /\b(?:manual|founder|human|admin|local)(?:\s+(?:edit|authoritative|override))?\b/i.test(source);
}

function isUnknownBioColumnValue(key, value) {
  if (key === "bio_max_alone_hours" || key === "bio_size") return value === null || value === undefined || value === "";
  return value === null || value === undefined || value === "" || value === "unknown";
}

// Fresh current-version enrichment supersedes earlier AI/biography-derived
// bio_* values, including when the fresh result is unknown. Structured source
// facts have already been mirrored into nextColumns by normalizeAiTraits and
// therefore remain authoritative. Existing bio_* values are retained only
// when the row explicitly carries manual/local provenance; this prevents both
// historical AI guesses from surviving indefinitely and later enrichment from
// overwriting a known human-authoritative value.
function mergeExistingBioColumns(nextColumns, dog) {
  const merged = { ...nextColumns };
  const carriedForwardFields = [];
  const preservedAuthoritativeFields = [];

  if (!hasManualBioProvenance(dog)) {
    return { merged, carriedForwardFields, preservedAuthoritativeFields };
  }

  for (const key of [
    "bio_good_with_kids",
    "bio_good_with_dogs",
    "bio_good_with_cats",
    "bio_first_time_friendly",
    "bio_potty_trained",
    "bio_energy_level",
    "bio_shedding_level",
    "bio_exercise_needs",
    "bio_training_needs",
    "bio_barking_level",
    "bio_grooming_level",
    "bio_max_alone_hours",
    "bio_size",
  ]) {
    if (!isUnknownBioColumnValue(key, dog?.[key])) {
      merged[key] = dog[key];
      preservedAuthoritativeFields.push(key);
    }
  }

  if (preservedAuthoritativeFields.includes("bio_max_alone_hours")) {
    merged.bio_max_alone_hours_label = dog?.bio_max_alone_hours_label || aloneHoursLabel(dog.bio_max_alone_hours);
  }
  if (preservedAuthoritativeFields.length) merged.bio_traits_source = dog.bio_traits_source;

  return { merged, carriedForwardFields, preservedAuthoritativeFields };
}

async function callOpenAI(prompt) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), OPENAI_TIMEOUT_MS);

  try {
    const response = await fetch(OPENAI_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${openAiApiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              "You extract structured dog adoption matching traits from listings. You are cautious and return valid JSON only.",
          },
          {
            role: "user",
            content: prompt,
          },
        ],
      }),
    });

    const json = await response.json();

    if (!response.ok) {
      throw new Error(
        `OpenAI ${response.status}: ${json?.error?.message || JSON.stringify(json)}`
      );
    }

    runTokenUsage.input += Number(json.usage?.prompt_tokens || 0);
    runTokenUsage.output += Number(json.usage?.completion_tokens || 0);
    runTokenUsage.total += Number(json.usage?.total_tokens || 0);

    return json.choices?.[0]?.message?.content || "";
  } catch (error) {
    if (controller.signal.aborted || error?.name === "AbortError") {
      const timeoutError = new Error(`OpenAI request timed out after ${OPENAI_TIMEOUT_MS / 1000} seconds`);
      timeoutError.name = "TimeoutError";
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

// Fields that actually affect the site (matching, trait display, review
// queue) — used alongside normalized enrichment metadata to decide whether a
// run produced anything worth writing. bio_traits_updated_at and
// ai_enriched_at are intentionally excluded because they are run timestamps.
const MEANINGFUL_BIO_FIELDS = [
  "bio_good_with_kids",
  "bio_good_with_dogs",
  "bio_good_with_cats",
  "bio_first_time_friendly",
  "bio_potty_trained",
  "bio_energy_level",
  "bio_shedding_level",
  "bio_max_alone_hours",
  "bio_max_alone_hours_label",
  "bio_exercise_needs",
  "bio_training_needs",
  "bio_barking_level",
  "bio_grooming_level",
  "bio_size",
  "bio_traits_source",
];

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== "object") return value;

  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, canonicalize(value[key])])
  );
}

function meaningfulAiTraits(value) {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = null;
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const copy = JSON.parse(JSON.stringify(parsed));
  if (copy.source && typeof copy.source === "object") {
    delete copy.source.enriched_at;
  }
  return canonicalize(copy);
}

function hasMeaningfulChange(next, dog) {
  const {
    bioColumns,
    aiTraits,
    enrichmentVersion,
    aiConfidenceScore,
    needsHumanReview,
    enrichedSourceHash,
  } = next;

  if (String(dog?.ai_enrichment_version || "") !== String(enrichmentVersion || "")) return true;
  if (Boolean(dog?.needs_human_review) !== Boolean(needsHumanReview)) return true;
  if (normalizeConfidence(dog?.ai_confidence_score) !== normalizeConfidence(aiConfidenceScore)) return true;
  if (String(dog?.ai_enriched_source_hash ?? "") !== String(enrichedSourceHash ?? "")) return true;

  if (
    JSON.stringify(meaningfulAiTraits(dog?.ai_traits)) !==
    JSON.stringify(meaningfulAiTraits(aiTraits))
  ) {
    return true;
  }

  return MEANINGFUL_BIO_FIELDS.some((key) => {
    const next = bioColumns[key] ?? null;
    const current = dog?.[key] ?? null;
    return String(next) !== String(current);
  });
}

async function enrichOneDog(dog, { dryRun = false } = {}) {
  const dogInput = asDogInput(dog);

  if (
    !dogInput.description &&
    !dogInput.breed &&
    !dogInput.size &&
    !dogInput.gender &&
    dogInput.age_years === null &&
    !dogInput.age_text &&
    !dogInput.current_energy_level
  ) {
    console.log(`Skipping ${dog.name || dog.id}: not enough data`);
    return null;
  }

  const started = Date.now();
  const content = await callOpenAI(buildPrompt(dogInput));
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);

  const parsed = safeParseJson(content);
  const aiTraits = normalizeAiTraits(parsed, dogInput);
  const inferredAdultSize = inferExpectedAdultSizeForPuppy(dogInput);
  if (inferredAdultSize) {
    aiTraits.size = {
      value: inferredAdultSize,
      confidence: 0.6,
      evidence: "Adult size estimated from puppy age and breed context.",
      evidence_basis: "profile_inference",
      derived_from: ["age", "breed"],
    };
    aiTraits.caution_notes = [
      `AI estimated likely adult size as ${inferredAdultSize} from breed and age. This is stored as an estimate and does not overwrite the shelter/API size field.`,
      ...aiTraits.caution_notes,
    ].slice(0, 8);
  }
  const { merged: bioColumns, carriedForwardFields } = mergeExistingBioColumns(
    buildBioColumns(aiTraits, inferredAdultSize),
    dog
  );

  if (carriedForwardFields.length) {
    aiTraits.needs_human_review = true;
    aiTraits.caution_notes = [
      `Carried forward from a previous run without fresh supporting evidence, so this needs a human check rather than being treated as verified: ${carriedForwardFields.map(bioFieldLabel).join(", ")}.`,
      ...aiTraits.caution_notes,
    ].slice(0, 8);
  }

  const enrichedSourceHash = dog?.source_content_hash ?? dog?.ai_enriched_source_hash ?? null;
  const nextEnrichment = {
    bioColumns,
    aiTraits,
    enrichmentVersion: AI_ENRICHMENT_VERSION,
    aiConfidenceScore: aiTraits.overall_confidence,
    needsHumanReview: aiTraits.needs_human_review,
    enrichedSourceHash,
  };
  const meaningfulChange = hasMeaningfulChange(nextEnrichment, dog);

  if (dryRun) {
    return { aiTraits, bioColumns, carriedForwardFields, inferredAdultSize, elapsed, meaningfulChange, dryRun: true };
  }

  if (!meaningfulChange) {
    // Even though there's nothing worth writing to bio_*/ai_traits, the
    // source data WAS just re-checked against today's source_content_hash.
    // Without acknowledging that here, a dog whose structured fields changed
    // but whose derived bio traits happened to net out the same would stay
    // permanently flagged as "changed" and get re-sent to OpenAI on every
    // future run, forever, for no reason — the one thing --limit/eligibility
    // filtering is meant to prevent.
    const nextSourceHash = dog?.source_content_hash ?? null;
    if (nextSourceHash !== null && nextSourceHash !== (dog?.ai_enriched_source_hash ?? null)) {
      const { error: ackError } = await supabase
        .from("dogs")
        .update({ ai_enriched_source_hash: nextSourceHash })
        .eq("id", dog.id);
      if (ackError) throw ackError;
    }

    return { aiTraits, bioColumns, carriedForwardFields, inferredAdultSize, elapsed, meaningfulChange, skipped: true };
  }

  const updatePayload = {
    ai_traits: aiTraits,
    ai_enriched_at: new Date().toISOString(),
    ai_enrichment_version: AI_ENRICHMENT_VERSION,
    ai_confidence_score: aiTraits.overall_confidence,
    needs_human_review: aiTraits.needs_human_review,
    ai_enriched_source_hash: enrichedSourceHash,
    ...bioColumns,
  };

  const { error } = await supabase
    .from("dogs")
    .update(updatePayload)
    .eq("id", dog.id);

  if (error) throw error;

  return { aiTraits, bioColumns, carriedForwardFields, inferredAdultSize, elapsed };
}

const ENRICHMENT_DOG_SELECT = `
      id,
      name,
      breed,
      gender,
      age_years,
      age_text,
      size,
      energy_level,
      activity_level,
      description,
      placement_note,
      qualities,
      play_styles,
      good_with_kids,
      good_with_dogs,
      good_with_cats,
      good_with_small_animals,
      potty_trained,
      first_time_friendly,
      hypoallergenic,
      shedding_level,
      grooming_level,
      barking_level,
      max_alone_hours,
      yard_required,
      fence_needs,
      exercise_needs,
      obedience_training,
      owner_experience,
      shelter_name,
      ai_traits,
      ai_enriched_at,
      ai_enrichment_version,
      ai_confidence_score,
      bio_good_with_kids,
      bio_good_with_dogs,
      bio_good_with_cats,
      bio_first_time_friendly,
      bio_potty_trained,
      bio_energy_level,
      bio_shedding_level,
      bio_max_alone_hours,
      bio_max_alone_hours_label,
      bio_exercise_needs,
      bio_training_needs,
      bio_barking_level,
      bio_grooming_level,
      bio_size,
      bio_traits_source,
      bio_traits_updated_at,
      needs_human_review,
      source_content_hash,
      ai_enriched_source_hash,
      adoptable,
      adoption_pending,
      availability_status,
      urgency_level,
      rescuegroups_id,
      rescuegroups_org_id,
      source,
      external_id,
      source_url,
      adoption_url,
      placement_state,
      photo_url,
      last_checked_at,
      imported_status,
      ingestion_source_id,
      shelters (
        name
      ),
      ingestion_sources (
        id,
        source_type,
        external_org_id,
        enabled,
        publication_eligible,
        last_successful_sync_at
      )
    `;

async function collectPaginatedDogs(fetchPage, { pageSize = 1000, maxPages = 100 } = {}) {
  const rows = [];
  for (let page = 0; page < maxPages; page += 1) {
    const batch = await fetchPage(page * pageSize, page * pageSize + pageSize - 1);
    rows.push(...batch);
    if (batch.length < pageSize) return rows;
  }
  throw new Error(`Dog eligibility scan exceeded ${maxPages} pages of ${pageSize}; raise the explicit bound after review.`);
}

function resolveEnrichmentCandidates(visible, { limit, force, dogId }) {
  if (force) {
    return {
      dogs: visible.slice(0, limit),
      eligibleCount: null,
      reasonCounts: null,
    };
  }

  if (dogId && visible.length === 0) {
    throw new Error(`Target dog ${dogId} was not found or is not publicly visible.`);
  }

  const eligible = [];
  const reasonCounts = { new: 0, version_outdated: 0, content_changed: 0 };

  for (const dog of visible) {
    const reason = getEnrichmentEligibilityReason(dog);
    if (!reason) continue;
    reasonCounts[reason] += 1;
    eligible.push(dog);
  }

  if (dogId && eligible.length === 0) {
    throw new Error(`Target dog ${dogId} is not eligible for enrichment.`);
  }

  return {
    dogs: eligible.slice(0, limit),
    eligibleCount: eligible.length,
    reasonCounts,
  };
}

async function fetchDogs({ limit, force, dogId }) {
  const data = await collectPaginatedDogs(async (from, to) => {
    let query = supabase
      .from("dogs")
      .select(ENRICHMENT_DOG_SELECT)
      .eq("adoptable", true)
      .or("adoption_pending.is.null,adoption_pending.eq.false")
      .in("availability_status", ["available", "active", "unknown"])
      .neq("urgency_level", "Adopted")
      .order("created_at", { ascending: false })
      .range(from, to);
    if (dogId) query = query.eq("id", dogId);
    const { data: batch, error } = await query;
    if (error) throw error;
    return Array.isArray(batch) ? batch : [];
  });

  const { isPubliclyVisibleDog } = await import("../src/lib/dogVisibility.js");

  // The SQL filters above are a coarse pre-filter (adoptable/pending/status/
  // urgency); isPubliclyVisibleDog is the authoritative check that also
  // requires a trusted synced source or a verified listing, matching what
  // actually renders on the live site.
  const visible = data.filter(isPubliclyVisibleDog);

  // Column-to-column comparisons (source_content_hash vs
  // ai_enriched_source_hash) aren't expressible in a single PostgREST filter,
  // so eligibility is resolved here instead of in the query. Dataset size
  // (a handful of Michigan rescues) makes fetching the full visible set
  // before filtering/limiting a non-issue.
  const resolved = resolveEnrichmentCandidates(visible, { limit, force, dogId });
  if (resolved.reasonCounts) {
    console.log(
      `Eligible for enrichment: ${resolved.eligibleCount} (new: ${resolved.reasonCounts.new}, version outdated: ${resolved.reasonCounts.version_outdated}, content changed: ${resolved.reasonCounts.content_changed})`
    );
  }

  Object.defineProperty(resolved.dogs, "eligibleCount", {
    value: resolved.eligibleCount,
    enumerable: false,
  });
  return resolved.dogs;
}

function getEligibleCount(dogs) {
  return Number.isInteger(dogs?.eligibleCount) ? dogs.eligibleCount : dogs?.length || 0;
}

function backlogHistoryFromRuns(rows = []) {
  return (Array.isArray(rows) ? rows : []).map((row) => {
    const match = String(row?.error_summary || "").match(/BACKLOG_PENDING remaining=(\d+)/);
    return match ? Number(match[1]) : null;
  });
}

function shouldAlertForBacklogGrowth(remaining, previousCounts = []) {
  const prior = previousCounts[0];
  return Number.isFinite(remaining) && remaining > 0 && Number.isFinite(prior) && remaining > prior;
}

function consecutiveBacklogRuns(previousCounts = []) {
  let pendingRuns = 1;
  for (const count of previousCounts) {
    if (!Number.isFinite(count)) break;
    pendingRuns += 1;
  }
  return pendingRuns;
}

function shouldAlertForPersistentBacklog(remaining, previousCounts = [], threshold = 3) {
  return Number(remaining) > 0 && consecutiveBacklogRuns(previousCounts) >= threshold;
}

function isDaccDog(dog) {
  return String(dog?.rescuegroups_org_id || "") === DACC_RESCUEGROUPS_ORG_ID;
}

// True for a DACC dog whose description is still blank/generic — i.e. one
// that hasn't yet had a real chance at scripts/enrich-dacc-bios.cjs's
// ShelterManager bio recovery, or whose most recent recovery attempt failed
// or didn't find a match. Enriching a dog in this state under "new" or
// "version_outdated" would recreate the incomplete-evidence problem the bio
// backfill exists to fix (see Charlie/#837229e1 investigation). Reuses
// enrich-dacc-bios.cjs's own isGenericDescription so both scripts agree on
// what counts as "no real bio yet".
function isAwaitingDaccBioRecovery(dog) {
  return isDaccDog(dog) && isGenericDescription(dog?.description);
}

// "new" — never enriched at all.
// "version_outdated" — enriched under an older AI_ENRICHMENT_VERSION (e.g.
//   after a prompt/logic change), independent of whether source data moved.
// "content_changed" — already enriched under the current version, but the
//   bio/structured fields it was enriched against have since changed
//   (source_content_hash no longer matches what was last enriched).
// A dog with no source_content_hash yet (e.g. never touched by
// sync-rescuegroups-dogs.cjs/enrich-dacc-bios.cjs since those started
// stamping it) is never treated as "changed" purely from that absence —
// only a genuine hash mismatch counts.
function computeRawEligibilityReason(dog) {
  if (!dog?.ai_enriched_at) return "new";
  if (dog?.ai_enrichment_version !== AI_ENRICHMENT_VERSION) {
    return "version_outdated";
  }

  const currentHash = dog?.source_content_hash ?? null;
  if (currentHash !== null && currentHash !== (dog?.ai_enriched_source_hash ?? null)) {
    return "content_changed";
  }

  return null;
}

function getEnrichmentEligibilityReason(dog) {
  const reason = computeRawEligibilityReason(dog);

  // Block only the reasons that would enrich a DACC dog off a description
  // that's still blank/generic. "content_changed" is deliberately let
  // through unchanged — once the bio actually lands (description becomes
  // non-generic), source_content_hash changes and that's exactly the
  // signal that should make the dog eligible again, no separate workflow
  // flag required. A DACC dog with a real, already-meaningful description
  // is never touched by this guard at all.
  if ((reason === "new" || reason === "version_outdated") && isAwaitingDaccBioRecovery(dog)) {
    return null;
  }

  return reason;
}

function emptyRunStats() {
  return {
    attempted: 0,
    updated: 0,
    skippedNoChange: 0,
    skippedNoData: 0,
    failed: 0,
  };
}

function addRunStats(total, batch) {
  for (const key of Object.keys(total)) total[key] += batch[key] || 0;
}

function conciseErrorReason(error) {
  const raw = String(error?.message || error || "Unknown error").replace(/\s+/g, " ").trim();
  if (error?.name === "TimeoutError" || /\b(?:abort(?:ed)?|timed?\s*out|timeout)\b/i.test(raw)) {
    return /timed?\s*out|timeout/i.test(raw)
      ? raw.slice(0, 300)
      : `Request timed out after ${OPENAI_TIMEOUT_MS / 1000} seconds`;
  }
  return raw.slice(0, 300) || "Unknown error";
}

function dogFailure(dog, error, attempt) {
  return {
    dogId: String(dog?.id || "unknown-id"),
    dogName: cleanText(dog?.name || "Unnamed dog", 100),
    attempt: Number(attempt || 1),
    reason: conciseErrorReason(error),
  };
}

function formatRunErrorSummary(failures = [], error = null, maxLength = MAX_ERROR_SUMMARY_LENGTH) {
  const entries = failures.map((failure) => {
    const name = cleanText(failure?.dogName || "Unnamed dog", 100);
    const id = cleanText(failure?.dogId || "unknown-id", 100);
    const attempt = Number(failure?.attempt || 1);
    const reason = cleanText(failure?.reason || "Unknown error", 300);
    return `${name} (${id}), attempt ${attempt}: ${reason}`;
  });

  if (error) entries.push(`Run error: ${conciseErrorReason(error)}`);
  if (!entries.length) return null;

  let summary = "";
  for (let index = 0; index < entries.length; index += 1) {
    const separator = summary ? "; " : "";
    const remaining = entries.length - index;
    const suffix = remaining > 1 ? `; (+${remaining - 1} more)` : "";
    const available = maxLength - summary.length - separator.length;
    if (entries[index].length + suffix.length > available) {
      const clipped = entries[index].slice(0, Math.max(0, available - suffix.length));
      summary += `${separator}${clipped}${suffix}`;
      break;
    }
    summary += `${separator}${entries[index]}`;
  }

  return summary.slice(0, maxLength);
}

function determineRunStatus(stats, { error = null } = {}) {
  const failed = Number(stats?.failed || 0) + (error && !stats?.failed ? 1 : 0);
  if (failed <= 0 && !error) return "success";
  const completed = Number(stats?.updated || 0) + Number(stats?.skippedNoChange || 0);
  return completed > 0 ? "partial" : "failed";
}

function estimateBacklogUsage(backlogCount, runs = []) {
  const eligibleRuns = runs.filter((run) =>
    run?.model === MODEL && run?.status === "success" &&
    Number(run?.failed_count || 0) === 0 && Number(run?.attempted_count || 0) > 0
  );
  const attempted = eligibleRuns.reduce((sum, run) => sum + Number(run.attempted_count || 0), 0);
  if (!Number.isInteger(backlogCount) || backlogCount <= 0 || attempted <= 0) return null;
  const inputPerDog = eligibleRuns.reduce((sum, run) => sum + Number(run.input_tokens || 0), 0) / attempted;
  const outputPerDog = eligibleRuns.reduce((sum, run) => sum + Number(run.output_tokens || 0), 0) / attempted;
  const inputTokens = Math.ceil(inputPerDog * backlogCount);
  const outputTokens = Math.ceil(outputPerDog * backlogCount);
  const estimatedUsd = (inputTokens * MODEL_INPUT_USD_PER_MILLION + outputTokens * MODEL_OUTPUT_USD_PER_MILLION) / 1_000_000;
  return { sampleRuns: eligibleRuns.length, inputTokens, outputTokens, estimatedUsd };
}

function buildRunFinalizationPayload(
  stats,
  { status = determineRunStatus(stats), error = null, failures = [], tokenUsage = runTokenUsage, finishedAt = new Date().toISOString(), backlogRemainingCount = null } = {}
) {
  const backlogPending = Number.isInteger(backlogRemainingCount) && backlogRemainingCount > 0 && !error;
  return {
    finished_at: finishedAt,
    status: backlogPending ? "partial" : status,
    attempted_count: Number(stats?.attempted || 0),
    succeeded_count: Number(stats?.updated || 0),
    skipped_count: Number((stats?.skippedNoChange || 0) + (stats?.skippedNoData || 0)),
    failed_count: Number(stats?.failed || (error ? 1 : 0)),
    input_tokens: Number(tokenUsage?.input || 0),
    output_tokens: Number(tokenUsage?.output || 0),
    total_tokens: Number(tokenUsage?.total || 0),
    error_summary: backlogPending
      ? `BACKLOG_PENDING remaining=${backlogRemainingCount}; processing cap reached with no AI or database failures.`
      : formatRunErrorSummary(failures, error),
  };
}

function printRunStats(stats, { dryRun = false, heading = "AI enrichment complete" } = {}) {
  console.log("\n========================================");
  console.log(dryRun ? "AI enrichment dry run complete (nothing written)" : heading);
  console.log(`Attempted: ${stats.attempted}`);
  console.log(`${dryRun ? "Would update" : "Updated"}: ${stats.updated}`);
  console.log(`Skipped (no meaningful change): ${stats.skippedNoChange}`);
  console.log(`Skipped (not enough source data): ${stats.skippedNoData}`);
  console.log(`Failed: ${stats.failed}`);
  console.log(`Token usage: input=${runTokenUsage.input}, output=${runTokenUsage.output}, total=${runTokenUsage.total}`);
  console.log("========================================");
}

async function processDogBatch(
  dogs,
  { dryRun = false, failureAttempts = new Map(), maxAttempts = DEFAULT_MAX_ATTEMPTS, enrichDog = enrichOneDog } = {}
) {
  let updated = 0;
  let skippedNoChange = 0;
  let skippedNoData = 0;
  let failed = 0;
  const noDataDogs = [];
  const exhaustedFailures = [];
  const failures = [];

  for (const dog of dogs) {
    try {
      console.log(`\nEnriching: ${dog.name || dog.id}`);

      const result = await enrichDog(dog, { dryRun });
      if (!result) {
        skippedNoData += 1;
        noDataDogs.push(`${dog.name || "Unnamed dog"} (${dog.id})`);
        continue;
      }

      const { aiTraits, bioColumns, carriedForwardFields, elapsed, skipped } = result;

      if (skipped) {
        skippedNoChange += 1;
        console.log(`⏭️  No meaningful change for ${dog.name || dog.id} in ${elapsed}s — not writing (row left as-is).`);
        continue;
      }

      updated += 1;
      failureAttempts.delete(dog.id);

      const tags = Array.isArray(aiTraits.match_tags)
        ? aiTraits.match_tags.join(", ")
        : "";

      console.log(`${dryRun ? "🔍 Would update" : "✅ Updated"} ${dog.name || dog.id} in ${elapsed}s`);
      console.log(`   Confidence: ${aiTraits.overall_confidence}`);
      console.log(`   Review: ${aiTraits.needs_human_review ? "yes" : "no"}`);
      if (carriedForwardFields?.length) {
        console.log(`   Carried forward (unsupported, flagged for review): ${carriedForwardFields.map(bioFieldLabel).join(", ")}`);
      }
      console.log(`   bio_good_with_kids: ${bioColumns.bio_good_with_kids}`);
      console.log(`   bio_good_with_dogs: ${bioColumns.bio_good_with_dogs}`);
      console.log(`   bio_good_with_cats: ${bioColumns.bio_good_with_cats}`);
      console.log(`   bio_first_time_friendly: ${bioColumns.bio_first_time_friendly}`);
      console.log(`   bio_potty_trained: ${bioColumns.bio_potty_trained}`);
      console.log(`   bio_energy_level: ${bioColumns.bio_energy_level}`);
      console.log(`   bio_shedding_level: ${bioColumns.bio_shedding_level}`);
      console.log(`   bio_barking_level: ${bioColumns.bio_barking_level}`);
      console.log(`   bio_grooming_level: ${bioColumns.bio_grooming_level}`);
      console.log(`   bio_max_alone_hours: ${bioColumns.bio_max_alone_hours ?? "unknown"}`);
      console.log(`   bio_exercise_needs: ${bioColumns.bio_exercise_needs}`);
      console.log(`   bio_training_needs: ${bioColumns.bio_training_needs}`);
      console.log(`   bio_size: ${bioColumns.bio_size ?? "none"}`);
      if (tags) console.log(`   Tags: ${tags}`);
    } catch (error) {
      failed += 1;
      const attempts = (failureAttempts.get(dog.id) || 0) + 1;
      failureAttempts.set(dog.id, attempts);
      const failure = dogFailure(dog, error, attempts);
      failures.push(failure);
      console.error(`❌ Failed ${dog.name || dog.id}: ${failure.reason}`);
      console.error(`   Attempt ${attempts}/${maxAttempts}`);
      if (attempts >= maxAttempts) {
        exhaustedFailures.push(`${dog.name || "Unnamed dog"} (${dog.id})`);
      }
    }
  }

  const stats = {
    attempted: dogs.length,
    updated,
    skippedNoChange,
    skippedNoData,
    failed,
  };
  printRunStats(stats, { dryRun, heading: "AI enrichment batch complete" });
  return { stats, noDataDogs, exhaustedFailures, failures };
}

async function startAiRun(maxDogs) {
  const { data, error } = await supabase
    .from("ai_enrichment_runs")
    .insert({ model: MODEL, max_dogs: maxDogs, status: "running" })
    .select("id")
    .single();
  if (error) throw new Error(`Could not create AI enrichment run log: ${error.message}`);
  activeAiRunId = data.id;
  activeAiRunStats = emptyRunStats();
  activeAiRunFailures = [];
  const { data: priorRuns, error: historyError } = await supabase
    .from("ai_enrichment_runs")
    .select("model,status,failed_count,error_summary,started_at,attempted_count,input_tokens,output_tokens")
    .neq("id", activeAiRunId)
    .order("started_at", { ascending: false })
    .limit(5);
  if (historyError) {
    console.warn(`Could not read prior enrichment backlog summaries: ${historyError.message}`);
    previousBacklogCounts = [];
  } else {
    previousBacklogCounts = backlogHistoryFromRuns(priorRuns);
    recentUsageRuns = Array.isArray(priorRuns) ? priorRuns : [];
  }
}

function enrichmentArtifactRunIds(databaseRunId, githubRunId = process.env.GITHUB_RUN_ID) {
  return {
    run_id: githubRunId || null,
    database_run_id: databaseRunId,
  };
}

async function finishAiRun(stats, { status = determineRunStatus(stats), error = null, failures = [], backlogRemainingCount = null } = {}) {
  if (!activeAiRunId || !supabase) return;
  const runId = activeAiRunId;
  const finalStats = stats || activeAiRunStats;
  const finalFailures = failures.length ? failures : activeAiRunFailures;
  const finalStatus = status === "success" && (error || Number(finalStats?.failed || 0) > 0)
    ? determineRunStatus(finalStats, { error })
    : status;
  const payload = buildRunFinalizationPayload(finalStats, {
    status: finalStatus,
    error,
    failures: finalFailures,
    backlogRemainingCount,
  });
  const { error: updateError } = await supabase
    .from("ai_enrichment_runs")
    .update(payload)
    .eq("id", activeAiRunId);
  if (updateError) console.error(`Could not finalize AI enrichment run log: ${updateError.message}`);
  const runCostEstimate = (runTokenUsage.input * MODEL_INPUT_USD_PER_MILLION + runTokenUsage.output * MODEL_OUTPUT_USD_PER_MILLION) / 1_000_000;
  const remainingEstimate = Number.isInteger(backlogRemainingCount) && backlogRemainingCount > 0
    ? estimateBacklogUsage(backlogRemainingCount, recentUsageRuns)
    : null;
  try {
    await fs.mkdir("monitoring-output", { recursive: true });
    await fs.writeFile("monitoring-output/ai-enrichment-status.json", `${JSON.stringify({
    schema_version: 1,
    generated_at: new Date().toISOString(),
    ...enrichmentArtifactRunIds(runId),
    model: MODEL,
    status: payload.status,
    attempted: payload.attempted_count,
    updated: payload.succeeded_count,
    skipped: payload.skipped_count,
    failed: payload.failed_count,
    backlog_remaining: Number.isInteger(backlogRemainingCount) ? backlogRemainingCount : null,
    backlog_persistent: Number.isInteger(backlogRemainingCount) && shouldAlertForPersistentBacklog(backlogRemainingCount, previousBacklogCounts),
    backlog_growing: Number.isInteger(backlogRemainingCount) && shouldAlertForBacklogGrowth(backlogRemainingCount, previousBacklogCounts),
    input_tokens: payload.input_tokens,
    output_tokens: payload.output_tokens,
    total_tokens: payload.total_tokens,
    estimated_run_cost_usd: Number(runCostEstimate.toFixed(6)),
    estimated_remaining_cost_usd: remainingEstimate?.estimatedUsd ?? null,
    run_record_update_failed: Boolean(updateError),
    }, null, 2)}\n`, { mode: 0o600 });
  } catch (artifactError) {
    console.warn(`Could not write aggregate enrichment operations evidence: ${artifactError?.code || "write_failed"}`);
  }
  activeAiRunId = null;
  activeAiRunStats = null;
  activeAiRunFailures = [];
}

let previousBacklogCounts = [];
let recentUsageRuns = [];

async function writeEnrichmentSummary({ status, remaining = 0, stats = emptyRunStats(), persistent = false, growing = false }) {
  const lines = [
    "## AI enrichment queue",
    `- Outcome: ${status}`,
    `- Eligible dogs remaining: ${remaining}`,
    `- Attempted: ${stats.attempted}; updated: ${stats.updated}; failed: ${stats.failed}`,
    `- Tokens: ${runTokenUsage.input} input; ${runTokenUsage.output} output; ${runTokenUsage.total} total`,
  ];
  const estimate = estimateBacklogUsage(remaining, recentUsageRuns);
  if (estimate) {
    lines.push(`- Estimated remaining usage: ~${estimate.inputTokens} input and ~${estimate.outputTokens} output tokens (~$${estimate.estimatedUsd.toFixed(4)} at standard ${MODEL} rates; based on ${estimate.sampleRuns} recent successful run(s)).`);
  } else if (remaining > 0) {
    lines.push("- Estimated remaining cost: unavailable (no suitable successful token-usage history).");
  }
  if (persistent || growing) lines.push(`- Action required: backlog ${growing ? "grew" : `remained pending for ${consecutiveBacklogRuns(previousBacklogCounts)} consecutive runs`}.`);
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  await fs.appendFile(summaryPath, `${lines.join("\n")}\n\n`, { encoding: "utf8" });
}

async function main() {
  require("dotenv").config({ path: ".env.local" });
  if (String(process.env.AI_ENRICHMENT_ENABLED || "true").toLowerCase() === "false") {
    console.log("AI enrichment is disabled by AI_ENRICHMENT_ENABLED=false.");
    return;
  }
  initializeRuntime();

  const limit = parseBoundedPositiveInteger(getArg("limit", DEFAULT_LIMIT), DEFAULT_LIMIT, {
    name: "--limit",
    max: 100,
  });
  const force = hasFlag("force");
  const dryRun = hasFlag("dry-run");
  const drain = hasFlag("drain");
  const dogId = validateDogId(getArg("dog-id", null));
  const maxBatches = parseBoundedPositiveInteger(
    getArg("max-batches", DEFAULT_MAX_BATCHES),
    DEFAULT_MAX_BATCHES,
    { name: "--max-batches", max: 100 }
  );
  const maxAttempts = parseBoundedPositiveInteger(
    getArg("max-attempts", DEFAULT_MAX_ATTEMPTS),
    DEFAULT_MAX_ATTEMPTS,
    { name: "--max-attempts", max: 5 }
  );
  const retryDelayMs = parseBoundedPositiveInteger(
    getArg("retry-delay-ms", DEFAULT_RETRY_DELAY_MS),
    DEFAULT_RETRY_DELAY_MS,
    { name: "--retry-delay-ms", max: 60000 }
  );

  validateRunMode({ drain, force, dryRun, dogId });

  const maxDogsThisRun = drain ? limit * maxBatches : limit;
  if (!dryRun) await startAiRun(maxDogsThisRun);

  console.log("========================================");
  console.log("AI dog trait enrichment");
  console.log(`Model: ${MODEL}`);
  console.log(`Version: ${AI_ENRICHMENT_VERSION}`);
  console.log(`Batch limit: ${limit}`);
  console.log(`Drain eligible queue: ${drain ? "yes" : "no"}`);
  if (drain) {
    console.log(`Maximum batches: ${maxBatches}`);
    console.log(`Maximum attempts per dog: ${maxAttempts}`);
    console.log(`Retry delay after a failed batch: ${retryDelayMs}ms`);
  }
  console.log(`Force: ${force ? "yes" : "no"}`);
  console.log(`Dry run: ${dryRun ? "yes (calls OpenAI, writes nothing to Supabase)" : "no"}`);
  console.log(`Dog ID: ${dogId || "all eligible"}`);
  console.log("========================================");

  if (!drain) {
    const dogs = await fetchDogs({ limit, force, dogId });
    if (!dogs.length) {
      console.log("No dogs found to enrich.");
      if (!dryRun) await finishAiRun(emptyRunStats(), { backlogRemainingCount: 0 });
      return;
    }

    console.log(`Found ${dogs.length} dog(s) to enrich.`);
    const result = await processDogBatch(dogs, { dryRun, maxAttempts: 1 });
    if (!dryRun) {
      activeAiRunStats = result.stats;
      activeAiRunFailures = result.failures;
      await finishAiRun(result.stats, {
        status: determineRunStatus(result.stats),
        failures: result.failures,
      });
    }
    return;
  }

  const totals = emptyRunStats();
  const failureAttempts = new Map();
  const failures = [];
  let queueCleared = false;
  let batchesRun = 0;

  while (batchesRun < maxBatches) {
    const dogs = await fetchDogs({ limit, force: false, dogId: null });
    if (!dogs.length) {
      queueCleared = true;
      break;
    }

    batchesRun += 1;
    console.log(`\nStarting enrichment batch ${batchesRun}/${maxBatches} (${dogs.length} dog(s)).`);
    const result = await processDogBatch(dogs, {
      failureAttempts,
      maxAttempts,
    });
    addRunStats(totals, result.stats);
    failures.push(...result.failures);
    activeAiRunStats = { ...totals };
    activeAiRunFailures = [...failures];

    if (result.noDataDogs.length) {
      const error = new Error(
        `Eligible dog(s) could not be enriched because they lack usable source/profile data: ${result.noDataDogs.join(", ")}`
      );
      await finishAiRun(totals, { status: determineRunStatus(totals, { error }), error, failures });
      throw error;
    }
    if (result.exhaustedFailures.length) {
      const error = new Error(
        `Enrichment failed ${maxAttempts} times for: ${result.exhaustedFailures.join(", ")}`
      );
      await finishAiRun(totals, { status: determineRunStatus(totals, { error }), error, failures });
      throw error;
    }
    if (result.stats.failed > 0) {
      console.log(`Waiting ${retryDelayMs}ms before retrying failed eligible dog(s).`);
      await wait(retryDelayMs);
    }
  }

  if (!queueCleared) {
    const remaining = await fetchDogs({ limit: 1, force: false, dogId: null });
    const remainingCount = getEligibleCount(remaining);
    if (remainingCount > 0) {
      const growing = shouldAlertForBacklogGrowth(remainingCount, previousBacklogCounts);
      const persistent = shouldAlertForPersistentBacklog(remainingCount, previousBacklogCounts);
      console.warn(`Processing cap reached: ${remainingCount} eligible dog(s) remain. This is backlog, not an AI or database failure.`);
      printRunStats(totals, { heading: "AI enrichment capped with backlog pending" });
      await writeEnrichmentSummary({ status: "backlog pending", remaining: remainingCount, stats: totals, persistent, growing });
      await finishAiRun(totals, { status: "partial", failures, backlogRemainingCount: remainingCount });
      if (persistent || growing) {
        throw new Error(`Action required: enrichment backlog ${growing ? "grew" : "persisted across scheduled runs"}; ${remainingCount} eligible dog(s) remain.`);
      }
      return;
    }
    queueCleared = true;
  }

  console.log(`\nEligible enrichment queue cleared after ${batchesRun} batch(es).`);
  printRunStats(totals, { heading: "AI enrichment queue drain complete" });
  await finishAiRun(totals, { status: determineRunStatus(totals), failures, backlogRemainingCount: 0 });
  await writeEnrichmentSummary({ status: "queue cleared", stats: totals });
}

if (require.main === module) {
  main().catch(async (error) => {
    await finishAiRun(null, { status: "failed", error });
    console.error("Fatal error:", error);
    process.exit(1);
  });
}

// Exported so one-off review/reporting scripts can reuse the exact same
// extraction and normalization logic instead of duplicating it (and risking
// drift from what a real run would actually write).
module.exports = {
  hasOlderChildrenOnlySourceQuality,
  resolveSourceChildCompatibility,
  asDogInput,
  buildPrompt,
  callOpenAI,
  safeParseJson,
  normalizeAiTraits,
  normalizeUnknownMetadata,
  poodleIdentity,
  resolvePoodleShedding,
  inferExpectedAdultSizeForPuppy,
  buildBioColumns,
  mergeExistingBioColumns,
  hasMeaningfulChange,
  getEnrichmentEligibilityReason,
  parseBoundedPositiveInteger,
  bioFieldLabel,
  ENRICHMENT_DOG_SELECT,
  AI_ENRICHMENT_VERSION,
  collectPaginatedDogs,
  resolveEnrichmentCandidates,
  backlogHistoryFromRuns,
  shouldAlertForBacklogGrowth,
  shouldAlertForPersistentBacklog,
  consecutiveBacklogRuns,
  estimateBacklogUsage,
  getEligibleCount,
  validateDogId,
  validateRunMode,
  buildRunFinalizationPayload,
  enrichmentArtifactRunIds,
  conciseErrorReason,
  determineRunStatus,
  formatRunErrorSummary,
  processDogBatch,
};

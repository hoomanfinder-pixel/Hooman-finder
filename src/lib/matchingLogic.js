// src/lib/matchingLogic.js
//
import {
  CHILD_COMPATIBILITY,
  hasConservativelyYoungerChildren,
  hasSpecificChildAgeBand,
  resolveChildCompatibility,
} from "./childCompatibility.js";
import { classifyAloneTimeObservation, resolveAloneTimeEvidence } from "./aloneTimeEvidence.js";
import { extractPlayStyleEvidence } from "./playStyleEvidence.js";

// Match scoring has three deliberately separate layers:
// 1. rawCompatibilityPct: compatibility after source/confidence adjustment,
//    calculated only from questions with usable dog evidence.
// 2. evidencePresencePct / evidenceQualityPct: how much of the adopter's
//    scoreable quiz is covered, and how trustworthy that evidence is.
// 3. scorePct: the displayed percentage after the tunable coverage modifier.
//
// Unsupported questions never enter any denominator. Flexible/no-preference
// answers are also neutral: they do not give every dog points or coverage.

const MIN_ANSWERED_FOR_REAL_MATCH = 2;
const YARD_REQUIREMENT_CAUTION_CAP = 49;
const LIMITED_INFORMATION_COVERAGE_PCT = 60;

const DISPLAY_COVERAGE_FLOOR = 0.6;
const DISPLAY_COVERAGE_WEIGHT = 0.4;
const PRESENCE_SHARE_OF_COVERAGE = 0.5;
const QUALITY_SHARE_OF_COVERAGE = 0.5;

export const MATCH_WEIGHTS = {
  size_preference: 3,
  age_preference: 3,
  kids_in_home: 3,
  pets_in_home: 3,
  potty_requirement: 3,
  dog_social_preference: 2,
  first_time_owner: 1,
  housing_type: 1,
  separation_anxiety_willingness: 2,
  training_commitment_level: 2,
  noise_preference: 1,
  daily_walk_minutes: 2,
  energy_preference: 2,
  yard: 3,
  alone_time: 2,
  allergy_sensitivity: 2,
  shedding_preference: 1,
};

// Play interests break close ranking ties only. They never affect percentages,
// evidence coverage, recommendation tiers, or eligibility.
export const RANKING_PREFERENCE_WEIGHTS = Object.freeze({ play_styles: 0.5 });

const REASON_LABELS = {
  size_preference: "Size preference",
  age_preference: "Age preference",
  kids_in_home: "Children compatibility",
  pets_in_home: "Other-pet compatibility",
  potty_requirement: "Potty training",
  dog_social_preference: "Social fit with other dogs",
  first_time_owner: "First-time-owner fit",
  housing_type: "Home and apartment fit",
  separation_anxiety_willingness: "Separation and independence",
  training_commitment_level: "Training needs",
  noise_preference: "Barking and noise",
  daily_walk_minutes: "Daily exercise needs",
  energy_preference: "Energy level",
  yard: "Yard access",
  alone_time: "Weekday alone time",
  allergy_sensitivity: "Allergy and shedding needs",
  shedding_preference: "Shedding preference",
};

const ACTIVE_PREFERENCE_LABELS = {
  size_preference: "size",
  age_preference: "age",
  kids_in_home: "children in the home",
  pets_in_home: "other pets in the home",
  potty_requirement: "potty training",
  dog_social_preference: "social fit with other dogs",
  first_time_owner: "first-time ownership",
  housing_type: "home type",
  separation_anxiety_willingness: "separation anxiety",
  training_commitment_level: "training commitment",
  noise_preference: "noise level",
  daily_walk_minutes: "daily exercise",
  energy_preference: "energy level",
  yard: "yard access",
  alone_time: "alone time",
  allergy_sensitivity: "allergy needs",
  shedding_preference: "shedding",
};

export function questionAffectsMatchRanking(questionId) {
  return Object.hasOwn(MATCH_WEIGHTS, questionId) || Object.hasOwn(RANKING_PREFERENCE_WEIGHTS, questionId);
}

const DEFAULT_AI_CONFIDENCE = 0.35;
const BIO_EXPLICIT_STRENGTH = 0.65;
const BREED_COAT_INFERENCE_STRENGTH = 0.5;
const PROFILE_INFERENCE_STRENGTH = 0.25;

function clamp01(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : null;
}

function isEmptyAnswer(value) {
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === "string" ? value.trim() === "" : false;
}

function normalizeAnswerList(answer) {
  if (Array.isArray(answer)) return answer.map((value) => String(value).toLowerCase());
  return isEmptyAnswer(answer) ? [] : [String(answer).toLowerCase()];
}

function isNoPreferenceValue(value) {
  const neutral = new Set([
    "flexible",
    "no_preference",
    "not_sure",
    "unknown",
    "doesnt_matter",
    "does_not_matter",
    "no_matter",
    "varies",
  ]);
  const values = Array.isArray(value) ? value : [value];
  return values.some((entry) => neutral.has(String(entry ?? "").toLowerCase()));
}

function normalizeSize(value) {
  const normalized = String(value ?? "").toLowerCase().trim();
  if (!normalized) return "";
  if (normalized.includes("extra") || normalized === "xl" || normalized === "x-large" || normalized === "x_large") return "extra_large";
  if (normalized.includes("medium")) return "medium";
  if (normalized.includes("large")) return "large";
  if (normalized.includes("small")) return "small";
  return normalized;
}

function hasSpecificSizePreference(answer) {
  return normalizeAnswerList(answer).some((value) => !isNoPreferenceValue(value));
}

function matchesSelectedSize(dog, answer) {
  if (!hasSpecificSizePreference(answer) || !dog?.size) return true;
  const selected = normalizeAnswerList(answer).map(normalizeSize);
  return selected.includes(normalizeSize(dog.size));
}

function parsedAgeYearsFromText(ageText) {
  const text = String(ageText || "").toLowerCase().trim();
  if (!text) return null;
  const year = text.match(/(\d+(?:\.\d+)?)\s*year/);
  const month = text.match(/(\d+(?:\.\d+)?)\s*month/);
  const week = text.match(/(\d+(?:\.\d+)?)\s*week/);
  const day = text.match(/(\d+(?:\.\d+)?)\s*day/);
  if (!year && !month && !week && !day) return null;
  return Number(year?.[1] || 0) + Number(month?.[1] || 0) / 12 + Number(week?.[1] || 0) / 52 + Number(day?.[1] || 0) / 365;
}

function resolveAgeYears(ageYears, ageText) {
  const hasRaw = ageYears !== null && ageYears !== undefined && String(ageYears).trim() !== "";
  const raw = Number(ageYears);
  const parsed = parsedAgeYearsFromText(ageText);
  if (parsed === null) return hasRaw && Number.isFinite(raw) ? raw : null;
  if (!hasRaw || !Number.isFinite(raw) || Math.abs(raw - parsed) > 0.5) return parsed;
  return raw;
}

function ageBucket(ageYears, ageText) {
  const years = resolveAgeYears(ageYears, ageText);
  if (Number.isFinite(years)) return years < 2 ? "puppy" : years >= 7 ? "senior" : "adult";
  const text = String(ageText || "").toLowerCase();
  if (text.includes("puppy")) return "puppy";
  if (text.includes("senior")) return "senior";
  return "unknown";
}

function normalizeEnergy(value) {
  const normalized = String(value ?? "").toLowerCase().trim().replace(/\s+/g, "_").replace(/-/g, "_");
  if (!normalized || normalized === "unknown") return "";
  if (["low", "medium_low", "medium", "medium_high", "high"].includes(normalized)) return normalized;
  if (normalized.includes("moderate")) return "medium";
  if (normalized.includes("slightly")) return "medium_low";
  if (normalized.includes("highly")) return "high";
  return normalized.includes("high") ? "high" : normalized.includes("low") ? "low" : "";
}

function normalizeShedding(value) {
  const normalized = String(value ?? "").toLowerCase().trim().replace(/\s+/g, "_").replace(/-/g, "_");
  if (!normalized || normalized === "unknown") return "";
  if (["low", "medium", "high"].includes(normalized)) return normalized;
  if (["none", "minimal", "very_low"].includes(normalized)) return "low";
  if (["moderate", "average"].includes(normalized)) return "medium";
  if (["heavy", "very_high"].includes(normalized)) return "high";
  return "";
}

function normalizeBarking(value) {
  const normalized = String(value ?? "").toLowerCase().trim();
  if (!normalized || normalized === "unknown") return "";
  if (/quiet|none|minimal|low/.test(normalized)) return "quiet";
  if (/some|moderate|medium|vocal|high|alert/.test(normalized)) return "some";
  return "";
}

function truthy(value) {
  if (value === true) return true;
  return ["true", "yes", "y", "1"].includes(String(value ?? "").toLowerCase().trim());
}

function falsy(value) {
  if (value === false) return true;
  return ["false", "no", "n", "0"].includes(String(value ?? "").toLowerCase().trim());
}

function parseAiTraits(raw) {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function aiEvidenceForField(dog, field) {
  const traits = parseAiTraits(dog?.ai_traits);
  const traitKey = field === "max_alone_hours" ? "max_alone_hours_estimate" : field;
  const trait = traits?.[traitKey];
  const traitConfidence = Number(trait?.confidence);
  const rowConfidence = Number(dog?.ai_confidence_score);
  let confidence = Number.isFinite(traitConfidence)
    ? clamp01(traitConfidence)
    : Number.isFinite(rowConfidence)
      ? clamp01(rowConfidence)
      : DEFAULT_AI_CONFIDENCE;
  if (dog?.needs_human_review === true || traits?.needs_human_review === true) {
    confidence = Math.min(confidence, 0.35);
  }
  const basis = trait?.evidence_basis;
  const source = basis === "bio_explicit"
    ? "bio_explicit"
    : basis === "breed_coat_inference"
      ? "breed_coat_inference"
      : "profile_inference";
  const tierStrength = source === "bio_explicit"
    ? BIO_EXPLICIT_STRENGTH
    : source === "breed_coat_inference"
      ? BREED_COAT_INFERENCE_STRENGTH
      : PROFILE_INFERENCE_STRENGTH;
  return { source, confidence, strength: tierStrength * confidence, trait };
}

function adjustedAiCredit(dog, field, rawCompatibility) {
  const raw = clamp01(rawCompatibility);
  if (raw === null) return null;
  const evidence = aiEvidenceForField(dog, field);
  if (!evidence.trait || evidence.strength <= 0) return null;
  return {
    rawCompatibility: raw,
    adjustedCompatibility: 0.5 + evidence.strength * (raw - 0.5),
    source: evidence.source,
    confidence: evidence.confidence,
    evidenceStrength: evidence.strength,
  };
}

function structuredCredit(rawCompatibility) {
  const raw = clamp01(rawCompatibility);
  if (raw === null) return null;
  return {
    rawCompatibility: raw,
    adjustedCompatibility: raw,
    source: "structured",
    confidence: 1,
    evidenceStrength: 1,
  };
}

function bioExplicitCredit(rawCompatibility, confidence = 0.85) {
  const raw = clamp01(rawCompatibility);
  const normalizedConfidence = clamp01(confidence);
  if (raw === null || normalizedConfidence === null) return null;
  const evidenceStrength = BIO_EXPLICIT_STRENGTH * normalizedConfidence;
  return {
    rawCompatibility: raw,
    adjustedCompatibility: 0.5 + evidenceStrength * (raw - 0.5),
    source: "bio_explicit",
    confidence: normalizedConfidence,
    evidenceStrength,
  };
}

export function bioCompatibilityRaw(value, { field = null, answer = null, conditionalMode = "nuanced" } = {}) {
  const normalized = String(value ?? "").toLowerCase().trim();
  if (["yes", "true"].includes(normalized)) return 1;
  if (["most_likely", "likely"].includes(normalized)) return 0.9;
  if (["may_do_well", "maybe"].includes(normalized)) return conditionalMode === "legacy" ? 0.5 : 0.65;
  if (normalized === "selective") return 0.4;
  if (normalized === "only_dog") return 0.15;
  if (normalized === "older_children_only") {
    if (field !== "good_with_kids") return 0.5;
    const childAges = normalizeAnswerList(answer);
    if (childAges.some((age) => ["under_3", "3_5", "6_9"].includes(age))) return 0.15;
    if (childAges.includes("10_12")) return 0.65;
    if (childAges.length && childAges.every((age) => age === "13_plus")) return 0.9;
    return 0.5;
  }
  if (["no", "false"].includes(normalized)) return 0;
  return null;
}

function compatibilityEvidence(dog, field, structuredValue, bioValue, answer = null, matchOptions = {}) {
  if (structuredValue === true || truthy(structuredValue)) return structuredCredit(1);
  if (structuredValue === false || falsy(structuredValue)) return structuredCredit(0);
  return adjustedAiCredit(dog, field, bioCompatibilityRaw(bioValue, {
    field,
    answer,
    conditionalMode: matchOptions.conditionalMode,
  }));
}

function pottyEstimateRaw(dog) {
  const bioRaw = bioCompatibilityRaw(dog?.bio_potty_trained);
  const traitRaw = bioCompatibilityRaw(parseAiTraits(dog?.ai_traits)?.potty_trained?.value);
  return { bioRaw, traitRaw };
}

function evidenceDirectionsConflict(values) {
  const known = values.filter((value) => value !== null);
  return known.some((value) => value <= 0.5) && known.some((value) => value > 0.5);
}

// The source-provided boolean is authoritative. Biography and profile values
// remain estimates, even when they are confident or interpret explicit bio
// wording, and therefore cannot satisfy or fail a hard eligibility decision.
export function resolvePottyTrainingEvidence(dog) {
  const authoritative = dog?.potty_trained === true || truthy(dog?.potty_trained)
    ? true
    : dog?.potty_trained === false || falsy(dog?.potty_trained)
      ? false
      : null;
  const { bioRaw, traitRaw } = pottyEstimateRaw(dog);
  const estimatedValues = [bioRaw, traitRaw].filter((value) => value !== null);
  const conflict = evidenceDirectionsConflict([
    authoritative === null ? null : authoritative ? 1 : 0,
    ...estimatedValues,
  ]);

  return {
    authoritative,
    hasEstimate: estimatedValues.length > 0,
    conflict,
    needsConfirmation: authoritative === null || conflict,
  };
}

function dogSocialStyleEvidence(dog, preference) {
  const structuredStyle = String(
    dog?.dog_social_style ?? dog?.social_with_dogs ?? dog?.dog_social_behavior ?? ""
  ).toLowerCase().trim();
  const explicitlyOnlyDog = dog?.only_dog === true || truthy(dog?.only_dog_required);

  let style = explicitlyOnlyDog ? "only_dog" : "";
  if (!style && /only.?dog|must be.*only dog/.test(structuredStyle)) style = "only_dog";
  if (!style && /selective|slow intro|meet.?and.?greet/.test(structuredStyle)) style = "selective";
  if (!style && /highly social|very dog friendly|loves other dogs|social butterfly/.test(structuredStyle)) style = "highly_social";

  const rawForStyle = (value) => {
    if (preference === "very_dog_friendly") {
      return value === "highly_social" ? 1 : value === "selective" ? 0.3 : value === "only_dog" ? 0 : null;
    }
    if (preference === "selective_ok") {
      return value === "highly_social" || value === "selective" ? 1 : value === "only_dog" ? 0.4 : null;
    }
    if (preference === "only_dog") return value === "only_dog" ? 1 : null;
    return null;
  };

  if (style) return structuredCredit(rawForStyle(style));

  const traits = parseAiTraits(dog?.ai_traits);
  const trait = traits?.dog_social_style;
  const traitValue = String(trait?.value ?? "").toLowerCase();
  if (trait && trait?.evidence_basis === "bio_explicit") {
    const normalized = /only/.test(traitValue)
      ? "only_dog"
      : /selective/.test(traitValue)
        ? "selective"
        : /social|friendly/.test(traitValue)
          ? "highly_social"
          : "";
    const raw = rawForStyle(normalized);
    if (raw !== null) return bioExplicitCredit(raw, Number(trait.confidence));
  }

  const description = String(dog?.description ?? "").toLowerCase();
  if (/\b(only dog|must be (?:the )?only dog|no other dogs)\b/.test(description)) style = "only_dog";
  else if (/\b(dog selective|selective with dogs|slow introductions?|proper introductions?|dog meet and greet)\b/.test(description)) style = "selective";
  else if (/\b(loves other dogs|very dog friendly|highly social with dogs|social butterfly|thrives with other dogs|enjoys the company of other dogs)\b/.test(description)) style = "highly_social";

  const raw = rawForStyle(style);
  return raw === null ? null : bioExplicitCredit(raw, 0.9);
}

function separationAnxietyEvidence(dog) {
  const structured = dog?.separation_anxiety ?? dog?.has_separation_anxiety;
  if (structured === true || truthy(structured)) return structuredCredit(0);
  if (structured === false || falsy(structured)) return structuredCredit(1);

  const traits = parseAiTraits(dog?.ai_traits);
  const trait = traits?.separation_anxiety ?? traits?.anxiety_or_fear;
  const evidenceText = String(trait?.evidence ?? "").toLowerCase();
  if (trait?.evidence_basis === "bio_explicit" && evidenceText.includes("separation")) {
    const anxietyCompatibility = bioCompatibilityRaw(trait.value);
    if (anxietyCompatibility !== null) {
      return bioExplicitCredit(1 - anxietyCompatibility, Number(trait.confidence));
    }
  }

  const description = String(dog?.description ?? "").toLowerCase();
  if (/\b(no|without) separation anxiety\b/.test(description)) return bioExplicitCredit(1, 0.9);
  if (/\bseparation (?:anxiety|distress|concerns?)\b/.test(description)) return bioExplicitCredit(0, 0.9);
  return null;
}

function energyRaw(userValue, dogValue) {
  const order = ["low", "medium_low", "medium", "medium_high", "high"];
  const user = normalizeEnergy(userValue);
  const dog = normalizeEnergy(dogValue);
  const userIndex = order.indexOf(user);
  const dogIndex = order.indexOf(dog);
  if (userIndex < 0 || dogIndex < 0) return null;
  const distance = Math.abs(userIndex - dogIndex);
  return distance === 0 ? 1 : distance === 1 ? 0.65 : distance === 2 ? 0.25 : 0;
}

function sheddingRaw(preference, dogValue) {
  const target = normalizeShedding(preference);
  const dog = normalizeShedding(dogValue);
  if (!target || !dog) return null;
  if (target === "low") return dog === "low" ? 1 : dog === "medium" ? 0.35 : 0;
  return dog === target ? 1 : 0;
}

function needLevelRaw(userCapacity, dogNeed) {
  const needOrder = ["low", "medium_low", "medium", "medium_high", "high"];
  const needIndex = needOrder.indexOf(normalizeEnergy(dogNeed));
  const capacityIndex = { low: 1, medium: 2, high: 4 }[String(userCapacity).toLowerCase()];
  if (needIndex < 0 || capacityIndex === undefined) return null;
  const shortfall = needIndex - capacityIndex;
  return shortfall <= 0 ? 1 : shortfall === 1 ? 0.5 : shortfall === 2 ? 0.2 : 0;
}

function exerciseCapacity(answer) {
  return { "0_15": 0, "15_30": 1, "30_60": 3, "60_plus": 4 }[String(answer).toLowerCase()];
}

function exerciseRaw(answer, dogNeed) {
  const order = ["low", "medium_low", "medium", "medium_high", "high"];
  const capacity = exerciseCapacity(answer);
  const need = order.indexOf(normalizeEnergy(dogNeed));
  if (capacity === undefined || need < 0) return null;
  const shortfall = need - capacity;
  return shortfall <= 0 ? 1 : shortfall === 1 ? 0.6 : shortfall === 2 ? 0.2 : 0;
}

function barkingRaw(answer, barking) {
  const dog = normalizeBarking(barking);
  if (!dog) return null;
  const preference = String(answer).toLowerCase();
  if (["alert_ok", "some_ok"].includes(preference)) return 1;
  if (preference === "prefer_quiet") return dog === "quiet" ? 1 : 0.4;
  if (preference === "need_very_quiet") return dog === "quiet" ? 1 : 0;
  return null;
}

function aloneTimeNeededHours(answer) {
  const normalized = String(answer).toLowerCase();
  if (["lt4", "1to2", "1-2"].includes(normalized)) return 2;
  if (["4_6", "4to6", "3to4", "3-4"].includes(normalized)) return 4;
  if (["6_8", "6to8", "5to6", "5-6"].includes(normalized)) return 6;
  if (["8_plus", "gt8", "7to8", "7-8"].includes(normalized)) return 8;
  return null;
}

function hoursRaw(available, needed) {
  const hours = Number(available);
  if (!Number.isFinite(hours) || hours <= 0 || !needed) return null;
  return hours >= needed ? 1 : hours >= needed - 2 ? 0.45 : 0;
}

function confirmedYardRequirementType(dog) {
  const fence = String(dog?.fence_needs ?? "").toLowerCase().trim();
  const fenceNotRequired = !fence || /\b(no|none|not required|optional|unknown)\b/.test(fence);
  if (!fenceNotRequired) return "fenced_yard";
  if (dog?.yard_required === true || truthy(dog?.yard_required)) return "yard";
  return null;
}

function evidenceFromStructuredOrAi({ dog, field, structuredValue, aiValue, rawForValue }) {
  if (structuredValue !== null && structuredValue !== undefined && String(structuredValue).trim() !== "") {
    const raw = rawForValue(structuredValue);
    if (raw !== null) return structuredCredit(raw);
  }
  return adjustedAiCredit(dog, field, rawForValue(aiValue));
}

function combineEvidence(items) {
  const known = items.filter(Boolean);
  if (!known.length) return null;
  const average = (key) => known.reduce((sum, item) => sum + item[key], 0) / known.length;
  const sources = [...new Set(known.map((item) => item.source))];
  return {
    rawCompatibility: average("rawCompatibility"),
    adjustedCompatibility: average("adjustedCompatibility"),
    evidenceStrength: average("evidenceStrength"),
    confidence: average("confidence"),
    source: sources.length === 1 ? sources[0] : "mixed",
    knownParts: known.length,
    requestedParts: items.length,
  };
}

function result(questionId, evidence, explanation, { requested = true } = {}) {
  const weight = MATCH_WEIGHTS[questionId];
  if (!requested) return { questionId, weight, requested: false, evidence: null, contribution: null };
  if (!evidence) return { questionId, weight, requested: true, evidence: null, contribution: null };
  const contribution = {
    questionId,
    label: REASON_LABELS[questionId],
    weight,
    rawCompatibility: evidence.rawCompatibility,
    adjustedCompatibility: evidence.adjustedCompatibility,
    source: evidence.source,
    confidence: evidence.confidence,
    evidenceStrength: evidence.evidenceStrength,
    coverageFraction: evidence.requestedParts
      ? evidence.knownParts / evidence.requestedParts
      : 1,
    explanation,
    positive: evidence.adjustedCompatibility > 0.5,
  };
  return { questionId, weight, requested: true, evidence, contribution };
}

function compatibilityFitLanguage(evidence, { cautious = false } = {}) {
  if (evidence?.adjustedCompatibility > 0.5) return cautious ? "may fit" : "fits";
  return "may not fit";
}

function scoreQuestion(questionId, answer, dog, answersById = {}, matchOptions = {}) {
  if (isEmptyAnswer(answer) || isNoPreferenceValue(answer)) return result(questionId, null, "", { requested: false });

  switch (questionId) {
    case "size_preference": {
      const picks = normalizeAnswerList(answer).map(normalizeSize);
      if (dog?.size) return result(questionId, structuredCredit(picks.includes(normalizeSize(dog.size)) ? 1 : 0), `Shelter-listed size ${picks.includes(normalizeSize(dog.size)) ? "fits" : "does not fit"} your preference`);
      const value = normalizeSize(dog?.bio_size);
      return result(questionId, value ? adjustedAiCredit(dog, "size", picks.includes(value) ? 1 : 0) : null, `Estimated adult size ${picks.includes(value) ? "fits" : "may not fit"} your preference`);
    }
    case "age_preference": {
      const bucket = ageBucket(dog?.age_years, dog?.age_text);
      const evidence = bucket === "unknown" ? null : structuredCredit(normalizeAnswerList(answer).includes(bucket) ? 1 : 0);
      return result(questionId, evidence, `Listed age ${evidence?.rawCompatibility === 1 ? "fits" : "does not fit"} your preference`);
    }
    case "kids_in_home": {
      const childAnswers = normalizeAnswerList(answer);
      const needsKids = childAnswers.some((value) => !["no_children"].includes(value));
      if (!needsKids) return result(questionId, null, "", { requested: false });
      const childCompatibility = resolveChildCompatibility(dog);
      const needsSpecificAgeEvidence = hasSpecificChildAgeBand(childAnswers);
      let evidence;
      let explanation;

      if (childCompatibility.source === "structured") {
        // A broad shelter boolean such as isKidsOk=true is a valid general
        // child-compatibility fact, but it does not identify which child ages
        // were assessed. Keep the dog eligible while leaving an age-specific
        // preference unknown. Explicit negatives and source age restrictions
        // continue through the established exclusion and scoring paths.
        if (
          needsSpecificAgeEvidence &&
          childCompatibility.value === CHILD_COMPATIBILITY.YES
        ) {
          return result(questionId, null, "");
        }

        const rawCompatibility = bioCompatibilityRaw(childCompatibility.value, {
          field: "good_with_kids",
          answer: childAnswers,
          conditionalMode: matchOptions.conditionalMode,
        });
        evidence = structuredCredit(rawCompatibility);
        explanation = childCompatibility.value === CHILD_COMPATIBILITY.OLDER_CHILDREN_ONLY
          ? childAnswers.includes("children_visit") && !needsSpecificAgeEvidence
            ? "Shelter listing limits compatibility to older children; visiting children's ages are not specified"
            : rawCompatibility > 0.5
              ? "Shelter listing limits compatibility to older children; confirm the child's age and fit with the shelter"
              : "Shelter listing limits compatibility to older children and does not support the selected younger age band"
          : childAnswers.includes("children_visit") && !needsSpecificAgeEvidence
            ? `Shelter listing ${rawCompatibility ? "supports general" : "does not support"} child compatibility; visiting children's ages are not specified`
            : `Shelter listing ${rawCompatibility ? "supports" : "does not support"} a home with children`;
      } else {
        if (
          needsSpecificAgeEvidence &&
          ![
            CHILD_COMPATIBILITY.NO,
            CHILD_COMPATIBILITY.OLDER_CHILDREN_ONLY,
          ].includes(childCompatibility.value)
        ) {
          return result(questionId, null, "");
        }

        evidence = adjustedAiCredit(dog, "good_with_kids", bioCompatibilityRaw(childCompatibility.value, {
          field: "good_with_kids",
          answer: childAnswers,
          conditionalMode: matchOptions.conditionalMode,
        }));
        explanation = childAnswers.includes("children_visit") && !needsSpecificAgeEvidence
          ? `Available listing evidence ${evidence?.rawCompatibility > 0.5 ? "suggests possible general" : "does not clearly support"} child compatibility; visiting children's ages are not specified`
          : `Available listing evidence ${evidence?.rawCompatibility > 0.5 ? "suggests possible" : "does not clearly support"} child compatibility`;
      }

      return result(questionId, evidence, explanation);
    }
    case "pets_in_home": {
      const picks = normalizeAnswerList(answer);
      if (picks.includes("none")) return result(questionId, null, "", { requested: false });
      const items = [];
      if (picks.includes("dogs")) items.push(compatibilityEvidence(dog, "good_with_dogs", dog?.good_with_dogs, dog?.bio_good_with_dogs, null, matchOptions));
      if (picks.includes("cats")) items.push(compatibilityEvidence(dog, "good_with_cats", dog?.good_with_cats, dog?.bio_good_with_cats, null, matchOptions));
      if (picks.includes("small_pets") || picks.includes("small_animals")) {
        const value = dog?.good_with_small_animals ?? dog?.good_with_small_pets ?? null;
        items.push(value === true || value === false ? structuredCredit(value ? 1 : 0) : adjustedAiCredit(dog, "good_with_small_animals", bioCompatibilityRaw(parseAiTraits(dog?.ai_traits)?.good_with_small_animals?.value, { conditionalMode: matchOptions.conditionalMode })));
      }
      const evidence = combineEvidence(items);
      return result(questionId, evidence, evidence?.source === "structured" ? "Shelter-listed compatibility addresses the pets in your home" : "Available listing evidence partially addresses the pets in your home");
    }
    case "potty_requirement": {
      const required = String(answer).toLowerCase() === "must_be_trained";
      const preferred = String(answer).toLowerCase() === "preferred";
      if (!required && !preferred) return result(questionId, null, "", { requested: false });
      let evidence = compatibilityEvidence(dog, "potty_trained", dog?.potty_trained, dog?.bio_potty_trained);
      if (preferred && evidence) evidence = { ...evidence, rawCompatibility: 0.5 + evidence.rawCompatibility * 0.5, adjustedCompatibility: 0.5 + (evidence.adjustedCompatibility - 0.5) * 0.5 };
      const explanation = evidence?.source === "structured"
        ? `Shelter-listed potty-training status ${evidence.rawCompatibility > 0.5 ? "is confirmed as trained" : "is confirmed as not trained"}`
        : evidence
          ? "Estimated potty-training status influences this fit cautiously; confirm with the shelter or rescue"
          : "Potty-training status is unknown; confirm with the shelter or rescue";
      return result(questionId, evidence, explanation);
    }
    case "dog_social_preference": {
      const preference = String(answer).toLowerCase();
      const evidence = dogSocialStyleEvidence(dog, preference);
      const fitLanguage = compatibilityFitLanguage(evidence, {
        cautious: evidence?.source !== "structured",
      });
      return result(
        questionId,
        evidence,
        evidence?.source === "structured"
          ? `Shelter-listed social style ${fitLanguage} your preference around other dogs`
          : `Biography-derived social style ${fitLanguage} your preference around other dogs`
      );
    }
    case "first_time_owner": {
      if (String(answer).toLowerCase() !== "yes") return result(questionId, null, "", { requested: false });
      let structured = dog?.first_time_friendly;
      if (structured === null || structured === undefined) {
        const owner = String(dog?.owner_experience || "").toLowerCase();
        if (/experienced|advanced|breed experience/.test(owner)) structured = false;
      }
      const evidence = compatibilityEvidence(dog, "first_time_friendly", structured, dog?.bio_first_time_friendly);
      return result(questionId, evidence, evidence?.source === "structured" ? "Shelter guidance informs first-time-owner suitability" : "Estimated experience fit is applied cautiously");
    }
    case "housing_type": {
      const housing = String(answer).toLowerCase();
      if (!['apartment', 'townhouse'].includes(housing)) return result(questionId, null, "", { requested: false });
      const trait = parseAiTraits(dog?.ai_traits)?.apartment_friendly;
      const evidence = adjustedAiCredit(dog, "apartment_friendly", bioCompatibilityRaw(trait?.value));
      return result(questionId, evidence, "Estimated apartment suitability cautiously informs your home fit");
    }
    case "separation_anxiety_willingness": {
      if (String(answer).toLowerCase() !== "no") return result(questionId, null, "", { requested: false });
      const evidence = separationAnxietyEvidence(dog);
      const fitLanguage = compatibilityFitLanguage(evidence, {
        cautious: evidence?.source !== "structured",
      });
      return result(
        questionId,
        evidence,
        evidence?.source === "structured"
          ? `Shelter-listed separation-anxiety information ${fitLanguage} your stated limit`
          : `Biography-derived separation-anxiety information ${fitLanguage} your stated limit`
      );
    }
    case "training_commitment_level": {
      const structured = dog?.obedience_training;
      const ai = dog?.bio_training_needs ?? parseAiTraits(dog?.ai_traits)?.training_needs?.value;
      const evidence = evidenceFromStructuredOrAi({ dog, field: "training_needs", structuredValue: structured, aiValue: ai, rawForValue: (value) => needLevelRaw(answer, /needs? training|untrained/i.test(String(value)) ? "medium_high" : /well trained|advanced/i.test(String(value)) ? "low" : /basic|some training/i.test(String(value)) ? "medium_low" : value) });
      const fitLanguage = compatibilityFitLanguage(evidence, {
        cautious: evidence?.source !== "structured",
      });
      return result(
        questionId,
        evidence,
        evidence?.source === "structured"
          ? `Shelter-listed training level ${fitLanguage} your available training commitment`
          : `Estimated training needs ${fitLanguage} your available training commitment`
      );
    }
    case "noise_preference": {
      const evidence = evidenceFromStructuredOrAi({ dog, field: "barking_level", structuredValue: dog?.barking_level, aiValue: dog?.bio_barking_level ?? parseAiTraits(dog?.ai_traits)?.barking_level?.value, rawForValue: (value) => barkingRaw(answer, value) });
      return result(questionId, evidence, evidence?.source === "structured" ? "Shelter-listed barking tendency informs your noise preference" : "Estimated barking tendency cautiously informs your noise preference");
    }
    case "daily_walk_minutes": {
      const structured = dog?.exercise_needs ?? dog?.activity_level ?? dog?.energy_level;
      const ai = dog?.bio_exercise_needs ?? parseAiTraits(dog?.ai_traits)?.exercise_needs?.value;
      const evidence = evidenceFromStructuredOrAi({ dog, field: "exercise_needs", structuredValue: structured, aiValue: ai, rawForValue: (value) => exerciseRaw(answer, value) });
      const fitLanguage = compatibilityFitLanguage(evidence, {
        cautious: evidence?.source !== "structured",
      });
      return result(
        questionId,
        evidence,
        evidence?.source === "structured"
          ? `Shelter-listed exercise level ${fitLanguage} your daily walking capacity`
          : `Estimated exercise needs ${fitLanguage} your daily walking capacity`
      );
    }
    case "energy_preference": {
      const structured = dog?.energy_level ?? dog?.activity_level;
      const evidence = evidenceFromStructuredOrAi({ dog, field: "energy_level", structuredValue: structured, aiValue: dog?.bio_energy_level, rawForValue: (value) => energyRaw(answer, value) });
      const fitLanguage = compatibilityFitLanguage(evidence, {
        cautious: evidence?.source !== "structured",
      });
      return result(
        questionId,
        evidence,
        evidence?.source === "structured"
          ? `Shelter-listed energy level ${fitLanguage} your preference`
          : `Estimated energy level ${fitLanguage} your preference`
      );
    }
    case "yard": {
      const hasYard = String(answer).toLowerCase() === "yes";
      const requirement = confirmedYardRequirementType(dog);
      if (requirement) return result(questionId, structuredCredit(hasYard ? 1 : 0), hasYard ? "Your yard access fits the shelter-listed requirement" : "A shelter-listed yard requirement does not fit your current access");
      if (dog?.yard_required === false) return result(questionId, structuredCredit(1), "The shelter listing does not require a yard");
      const value = String(parseAiTraits(dog?.ai_traits)?.needs_yard?.value ?? "").toLowerCase();
      const raw = ["true", "likely"].includes(value) ? (hasYard ? 1 : 0) : value === "maybe" ? (hasYard ? 0.8 : 0.4) : null;
      return result(questionId, adjustedAiCredit(dog, "needs_yard", raw), "Estimated yard needs cautiously inform your home fit");
    }
    case "alone_time": {
      const needed = aloneTimeNeededHours(answer);
      const aloneEvidence = resolveAloneTimeEvidence(dog);
      const confirmedRaw = hoursRaw(aloneEvidence.structuredHours, needed);
      const bioRaw = hoursRaw(aloneEvidence.bioHours, needed);
      const bioConfidence = Number(parseAiTraits(dog?.ai_traits)?.max_alone_hours_estimate?.confidence);
      const evidence = aloneEvidence.conflict
        ? null
        : confirmedRaw !== null
        ? structuredCredit(confirmedRaw)
        : bioRaw !== null
          ? bioExplicitCredit(bioRaw, Number.isFinite(bioConfidence) ? bioConfidence : 0.82)
          : qualitativeAloneTimeCredit(dog, answersById);
      const fitLanguage = evidence?.rawCompatibility > 0.5 ? "may fit" : "may not fit";
      const qualitative = confirmedRaw === null && bioRaw === null && evidence !== null;
      return result(
        questionId,
        evidence,
        qualitative
          ? "Qualitative alone-time information can inform fit, but does not confirm your selected hours; ask the rescue about your routine"
          : evidence?.source === "structured"
          ? `Shelter-listed alone-time duration ${fitLanguage} your weekday routine`
          : `Biography-stated alone-time duration ${fitLanguage} your weekday routine; confirm the hours with the rescue`
      );
    }
    case "allergy_sensitivity": {
      const sensitivity = String(answer).toLowerCase();
      if (sensitivity === "no_allergies") return result(questionId, null, "", { requested: false });
      if (dog?.hypoallergenic === true) return result(questionId, structuredCredit(1), "Shelter listing identifies this dog as hypoallergenic; individual allergy responses vary and must be confirmed directly");
      if (dog?.hypoallergenic === false) {
        const raw = sensitivity === "mild_allergies" ? 0.5 : 0;
        return result(questionId, structuredCredit(raw), "Shelter listing does not identify this dog as hypoallergenic");
      }
      const activeSheddingPreference =
        !isEmptyAnswer(answersById?.shedding_preference) &&
        !isNoPreferenceValue(answersById?.shedding_preference) &&
        String(answersById?.shedding_preference).toLowerCase() !== "heavy_ok";
      if (activeSheddingPreference) {
        return result(questionId, null, "", { requested: false });
      }
      const allergyRaw = (value) => {
        const shedding = normalizeShedding(value);
        if (!shedding) return null;
        if (sensitivity === "mild_allergies") return shedding === "low" ? 1 : shedding === "medium" ? 0.6 : 0.2;
        return shedding === "low" ? 0.9 : shedding === "medium" ? 0.25 : 0;
      };
      const structured = normalizeShedding(dog?.shedding_level);
      const evidence = structured
        ? structuredCredit(allergyRaw(structured))
        : adjustedAiCredit(dog, "shedding_level", allergyRaw(dog?.bio_shedding_level));
      return result(
        questionId,
        evidence,
        evidence?.source === "structured"
          ? "Shelter-listed shedding level informs allergy-sensitive matching without guaranteeing an allergy-free response"
          : "Estimated low-shedding evidence cautiously informs allergy-sensitive matching; it is not a medical guarantee"
      );
    }
    case "shedding_preference": {
      if (String(answer).toLowerCase() === "heavy_ok") return result(questionId, null, "", { requested: false });
      const structured = normalizeShedding(dog?.shedding_level);
      const evidence = structured ? structuredCredit(sheddingRaw(answer, structured)) : adjustedAiCredit(dog, "shedding_level", sheddingRaw(answer, dog?.bio_shedding_level));
      const fitLanguage = compatibilityFitLanguage(evidence, {
        cautious: evidence?.source !== "structured",
      });
      return result(
        questionId,
        evidence,
        evidence?.source === "structured"
          ? `Shelter-listed shedding level ${fitLanguage} your preference`
          : `Estimated shedding level ${fitLanguage} your preference`
      );
    }
    default:
      return { questionId, weight: 0, requested: false, evidence: null, contribution: null };
  }
}

export function getConfirmedIncompatibilities(dog, answers) {
  const incompatibilities = [];
  const kids = normalizeAnswerList(answers?.kids_in_home);
  const needsKids = kids.some((value) => value !== "no_children");
  const childCompatibility = resolveChildCompatibility(dog);
  if (needsKids && childCompatibility.source === "structured" && childCompatibility.value === CHILD_COMPATIBILITY.NO) {
    incompatibilities.push({
      code: "confirmed_child_incompatibility",
      questionId: "kids_in_home",
      message: "This dog is listed as not compatible with children, but your household includes children.",
    });
  } else if (
    needsKids &&
    childCompatibility.source === "structured" &&
    childCompatibility.value === CHILD_COMPATIBILITY.OLDER_CHILDREN_ONLY &&
    hasConservativelyYoungerChildren(kids)
  ) {
    incompatibilities.push({
      code: "confirmed_child_age_restriction",
      questionId: "kids_in_home",
      message: "This dog is listed for older children only. Hooman Finder conservatively excludes the selected younger age band; confirm the shelter's exact age guidance.",
    });
  }

  const pets = normalizeAnswerList(answers?.pets_in_home);
  const dogDogs = dog?.good_with_dogs ?? dog?.dogs_ok ?? dog?.goodWithDogs;
  const dogCats = dog?.good_with_cats ?? dog?.cats_ok ?? dog?.goodWithCats;
  const dogSmallAnimals = dog?.good_with_small_animals ?? dog?.good_with_small_pets;
  if (pets.includes("dogs") && falsy(dogDogs)) {
    incompatibilities.push({
      code: "confirmed_dog_incompatibility",
      questionId: "pets_in_home",
      message: "This dog is listed as not compatible with other dogs, but your home includes a dog.",
    });
  }
  if (pets.includes("cats") && falsy(dogCats)) {
    incompatibilities.push({
      code: "confirmed_cat_incompatibility",
      questionId: "pets_in_home",
      message: "This dog is listed as not compatible with cats, but your home includes a cat.",
    });
  }
  if ((pets.includes("small_pets") || pets.includes("small_animals")) && falsy(dogSmallAnimals)) {
    incompatibilities.push({
      code: "confirmed_small_animal_incompatibility",
      questionId: "pets_in_home",
      message: "This dog is listed as not compatible with small animals, but your home includes small animals.",
    });
  }

  const pottyRequired = String(answers?.potty_requirement ?? "").toLowerCase() === "must_be_trained";
  const pottyEvidence = resolvePottyTrainingEvidence(dog);
  if (pottyRequired && pottyEvidence.authoritative === false) {
    incompatibilities.push({
      code: "confirmed_potty_training_incompatibility",
      questionId: "potty_requirement",
      message: "This dog is listed as not potty trained, but your quiz requires a potty-trained dog.",
    });
  }

  return incompatibilities;
}

function pottyTrainingConfirmationCautions(dog, answers) {
  if (String(answers?.potty_requirement ?? "").toLowerCase() !== "must_be_trained") return [];
  return resolvePottyTrainingEvidence(dog).needsConfirmation
    ? ["Potty training needs confirmation."]
    : [];
}

function aloneTimeConfirmationCautions(dog, answers) {
  const answer = String(answers?.alone_time ?? "").toLowerCase();
  if (!answer || isNoPreferenceValue(answer)) return [];
  const evidence = resolveAloneTimeEvidence(dog);
  if (evidence.bioDurationConflict) {
    return ["The listing gives conflicting alone-time durations; confirm current capacity with the rescue."];
  }
  if (evidence.durationConflict) {
    return ["Shelter-listed and biography-stated alone-time durations differ; confirm current capacity with the rescue."];
  }
  if (evidence.behaviorConflict) {
    return ["A stated alone-time duration conflicts with biography-described separation concerns; confirm current capacity with the rescue."];
  }
  if (evidence.structuredHours !== null) return [];
  if (evidence.bioHours !== null) {
    return ["Alone-time duration comes from the listing bio; confirm that the dog can manage your selected hours."];
  }
  if (evidence.legacyDurationUnverified) {
    return ["A stored alone-time estimate could not be verified from an explicit duration in the listing bio."];
  }
  if (evidence.observation === "general_independence") {
    return ["The listing mentions general independence, which does not establish the hours your routine requires."];
  }
  if (evidence.observation !== "unknown") {
    return ["The listing describes alone-time behavior but does not establish the hours your routine requires."];
  }
  return [];
}

function qualitativeAloneTimeCredit(dog, answers) {
  const evidence = resolveAloneTimeEvidence(dog);
  if (evidence.conflict || evidence.structuredHours !== null || evidence.bioHours !== null) return null;

  const rawByObservation = {
    observed_comfort: { lt4: 0.72, "4_6": 0.66, "6_8": 0.59, "8_plus": 0.53 },
    alone_comfort_claim: { lt4: 0.62, "4_6": 0.59, "6_8": 0.55, "8_plus": 0.52 },
    separation_concern: 0.3,
    significant_distress: 0.16,
  };
  const observationCredit = rawByObservation[evidence.observation];
  const routine = String(answers?.alone_time ?? "").toLowerCase();
  const raw = typeof observationCredit === "object"
    ? observationCredit[routine] ?? 0.55
    : observationCredit;
  if (raw === undefined) return null;

  if (
    ["separation_concern", "significant_distress"].includes(evidence.observation) &&
    String(answers?.separation_anxiety_willingness ?? "").toLowerCase() === "no"
  ) {
    return null;
  }

  const bioObservation = classifyAloneTimeObservation(dog?.description, {});
  if (bioObservation === evidence.observation) {
    return bioExplicitCredit(raw, evidence.observation === "observed_comfort" ? 0.55 : 0.45);
  }

  const trait = evidence.observationEvidence;
  const confidence = Number(trait?.confidence);
  if (trait?.value === evidence.observation && Number.isFinite(confidence) && confidence > 0) {
    return adjustedAiCredit(dog, "alone_time_observation", raw);
  }
  return null;
}

function getPlayStyleRankingPreference(dog, answers) {
  const selected = normalizeAnswerList(answers?.play_styles).filter((value) => value !== "no_preference");
  if (!selected.length) return { score: 0, matched: [] };
  const evidence = extractPlayStyleEvidence(dog?.description);
  const matched = selected.filter((style) => evidence.styles.includes(style));
  if (!matched.length) return { score: 0, matched: [] };
  return {
    score: RANKING_PREFERENCE_WEIGHTS.play_styles * matched.length / selected.length,
    matched,
  };
}

function confirmedYardRequirementCautions(dog, answers) {
  const yardType = confirmedYardRequirementType(dog);
  if (String(answers?.yard ?? "").toLowerCase() !== "no" || !yardType) return [];
  return [yardType === "fenced_yard"
    ? "This dog is listed as requiring a fenced yard, but your quiz says you do not have yard access."
    : "This dog is listed as requiring a yard or outdoor space, but your quiz says you do not have yard access."];
}

function completedScoreableAnswerCount(answers) {
  return Object.keys(MATCH_WEIGHTS).filter((questionId) => {
    const answer = answers?.[questionId];
    // This distinguishes an untouched quiz from one where the adopter has
    // responded. Score eligibility is based on active requested preferences
    // below, so flexible/no-preference answers cannot unlock a score.
    return !isEmptyAnswer(answer);
  }).length;
}

export function matchTierFromActivePct(scorePct, { limitedInformation = false } = {}) {
  if (scorePct == null || scorePct === "") {
    return limitedInformation
      ? { label: "Limited information", pillClass: "bg-amber-100 text-amber-950" }
      : { label: "Quiz needed", pillClass: "bg-white text-stone-950" };
  }
  const percentage = Number(scorePct);
  if (!Number.isFinite(percentage)) return { label: "Quiz needed", pillClass: "bg-white text-stone-950" };
  if (limitedInformation) return { label: "Limited information", pillClass: "bg-amber-100 text-amber-950" };
  if (percentage >= 85) return { label: "Strong potential fit", pillClass: "bg-emerald-700 text-white" };
  if (percentage >= 70) return { label: "Good potential fit", pillClass: "bg-indigo-600 text-white" };
  return { label: "Potential fit", pillClass: "bg-gray-800 text-white" };
}

// Within the existing Good-fit score band, a sufficiently documented result
// ranks ahead of a Limited-information result. This changes ordering only;
// score, recommendation tier, and eligibility are left untouched.
export function compareRankedMatchRows(a, b) {
  const aPct = Number.isFinite(Number(a?.scorePct)) ? Number(a.scorePct) : -1;
  const bPct = Number.isFinite(Number(b?.scorePct)) ? Number(b.scorePct) : -1;
  const sameGoodFitBand = aPct >= 70 && aPct < 85 && bPct >= 70 && bPct < 85;
  const aLimited = a?.breakdown?.limitedInformation === true;
  const bLimited = b?.breakdown?.limitedInformation === true;
  if (sameGoodFitBand && aLimited !== bLimited) return aLimited ? 1 : -1;
  if (bPct !== aPct) return bPct - aPct;
  const aCoverage = Number(a?.breakdown?.coverageComponent || 0);
  const bCoverage = Number(b?.breakdown?.coverageComponent || 0);
  if (bCoverage !== aCoverage) return bCoverage - aCoverage;
  const aRaw = Number(a?.breakdown?.rawCompatibility || 0);
  const bRaw = Number(b?.breakdown?.rawCompatibility || 0);
  if (bRaw !== aRaw) return bRaw - aRaw;
  const aPreference = Number(a?.breakdown?.rankingPreferenceScore || 0);
  const bPreference = Number(b?.breakdown?.rankingPreferenceScore || 0);
  if (bPreference !== aPreference) return bPreference - aPreference;
  return String(a?.dog?.name ?? "").localeCompare(String(b?.dog?.name ?? ""));
}

export function computeRankedMatches(dogs, answersById, matchOptions = {}) {
  const dogList = Array.isArray(dogs) ? dogs : [];
  const completedAnswerCount = completedScoreableAnswerCount(answersById);

  const rows = dogList
    .filter((dog) => getConfirmedIncompatibilities(dog, answersById).length === 0)
    // A specific quiz size choice is a strict constraint for confirmed source
    // sizes. Unknown sizes remain eligible and are presented as unverified.
    .filter((dog) => matchesSelectedSize(dog, answersById?.size_preference))
    .map((dog) => {
    const playStylePreference = getPlayStyleRankingPreference(dog, answersById);
    const questionResults = Object.keys(MATCH_WEIGHTS).map((questionId) => scoreQuestion(questionId, answersById?.[questionId], dog, answersById, matchOptions));
    const requested = questionResults.filter((entry) => entry.requested);
    const contributions = requested.map((entry) => entry.contribution).filter(Boolean);

    const requestedWeight = requested.reduce((sum, entry) => sum + entry.weight, 0);
    const knownWeight = contributions.reduce(
      (sum, entry) => sum + entry.weight * entry.coverageFraction,
      0
    );
    const earned = contributions.reduce(
      (sum, entry) => sum + entry.weight * entry.coverageFraction * entry.adjustedCompatibility,
      0
    );
    const qualityWeightedEvidence = contributions.reduce(
      (sum, entry) => sum + entry.weight * entry.coverageFraction * entry.evidenceStrength,
      0
    );

    const activePreferenceCount = requested.length;
    const activePreferenceIds = requested.map((entry) => entry.questionId);
    const activePreferenceLabels = activePreferenceIds.map(
      (questionId) => ACTIVE_PREFERENCE_LABELS[questionId] || REASON_LABELS[questionId] || questionId
    );
    const hasEnoughQuizInfo = activePreferenceCount >= MIN_ANSWERED_FOR_REAL_MATCH;
    const meaningfulScoreAvailable = hasEnoughQuizInfo && requestedWeight > 0 && knownWeight > 0;
    const rawCompatibility = meaningfulScoreAvailable ? earned / knownWeight : null;
    const evidencePresence = requestedWeight > 0 ? knownWeight / requestedWeight : null;
    const evidenceQuality = knownWeight > 0 ? qualityWeightedEvidence / knownWeight : null;
    const qualityAdjustedCoverage = requestedWeight > 0 ? qualityWeightedEvidence / requestedWeight : null;
    const coverageComponent = evidencePresence === null || qualityAdjustedCoverage === null
      ? null
      : PRESENCE_SHARE_OF_COVERAGE * evidencePresence + QUALITY_SHARE_OF_COVERAGE * qualityAdjustedCoverage;

    const rawScorePct = meaningfulScoreAvailable ? Math.round(rawCompatibility * 100) : null;
    const coverageAdjustedPct = meaningfulScoreAvailable
      ? Math.round(rawCompatibility * (DISPLAY_COVERAGE_FLOOR + DISPLAY_COVERAGE_WEIGHT * coverageComponent) * 100)
      : null;
    const yardRequirementCautions = confirmedYardRequirementCautions(dog, answersById);
    const compatibilityCautions = [
      ...pottyTrainingConfirmationCautions(dog, answersById),
      ...aloneTimeConfirmationCautions(dog, answersById),
      ...yardRequirementCautions,
    ];
    const scorePct = coverageAdjustedPct !== null && yardRequirementCautions.length
      ? Math.min(coverageAdjustedPct, YARD_REQUIREMENT_CAUTION_CAP)
      : coverageAdjustedPct;

    const evidencePresencePct = evidencePresence === null ? null : Math.round(evidencePresence * 100);
    const evidenceQualityPct = evidenceQuality === null ? null : Math.round(evidenceQuality * 100);
    const evidenceCoveragePct = coverageComponent === null ? null : Math.round(coverageComponent * 100);
    const limitedInformation = hasEnoughQuizInfo && requestedWeight > 0 &&
      (knownWeight === 0 || evidenceCoveragePct < LIMITED_INFORMATION_COVERAGE_PCT);

    const positiveContributions = contributions
      .filter((entry) => entry.positive)
      .sort((a, b) => b.weight * b.adjustedCompatibility - a.weight * a.adjustedCompatibility);
    const tradeoffContributions = contributions
      .filter((entry) => !entry.positive)
      .sort((a, b) => a.adjustedCompatibility - b.adjustedCompatibility);
    const matchReasons = positiveContributions.slice(0, 4).map((entry) => entry.explanation);
    const matchTradeoffs = tradeoffContributions.slice(0, 4).map((entry) => entry.explanation);
    const tier = matchTierFromActivePct(scorePct, { limitedInformation });

    return {
      dog,
      score: earned,
      scorePct,
      breakdown: {
        scorePct,
        rawScorePct,
        rawCompatibility,
        rawCompatibilityPct: rawScorePct,
        evidencePresence,
        evidencePresencePct,
        evidenceQuality,
        evidenceQualityPct,
        qualityAdjustedCoverage,
        coverageComponent,
        evidenceCoveragePct,
        evidenceCoveredWeight: knownWeight,
        evidenceRequestedWeight: requestedWeight,
        qualityWeightedEvidence,
        tierLabel: tier.label,
        limitedInformation,
        evidenceCoverageLabel: limitedInformation ? "Limited information" : "Sufficient information",
        answeredCount: activePreferenceCount,
        activePreferenceCount,
        activePreferenceIds,
        activePreferenceLabels,
        completedAnswerCount,
        rankingPreferenceScore: playStylePreference.score,
        rankingPreferenceReasons: playStylePreference.matched.length
          ? [`Listing mentions ${playStylePreference.matched.map((style) => style.replaceAll("_", " ")).join(", ")}; this small ranking preference does not change compatibility or confidence.`]
          : [],
        possible: knownWeight,
        enoughQuizInfo: meaningfulScoreAvailable,
        contributions,
        positiveContributions,
        tradeoffContributions,
        matchReasons,
        matchTradeoffs,
        topReasons: matchReasons,
        compatibilityCautions,
        emptyReason: completedAnswerCount === 0
          ? "no_quiz_answers"
          : !hasEnoughQuizInfo
            ? "too_few_quiz_answers"
            : requestedWeight <= 0
              ? "no_active_match_fields"
              : knownWeight <= 0
                ? "no_dog_evidence"
                : null,
      },
    };
    });

  rows.sort(compareRankedMatchRows);

  return rows;
}

export function rankDogs(dogs, answersById) {
  return computeRankedMatches(dogs, answersById).map((row) => {
    const tier = matchTierFromActivePct(row.scorePct, { limitedInformation: row.breakdown?.limitedInformation === true });
    const label = tier.label.toLowerCase();
    return {
      ...row.dog,
      scorePct: row.scorePct,
      match_level: label.includes("strong") ? "strong" : label.includes("good") ? "good" : label.includes("quiz") ? "quiz_needed" : "potential",
      breakdown: row.breakdown,
    };
  });
}

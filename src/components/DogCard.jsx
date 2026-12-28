// src/components/DogCard.jsx
import React, { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { createPortal } from "react-dom";
import {
  getListingWebsite,
  getDogSourceLocation,
  getDogSourceName,
} from "../lib/dogSource";
import { normalizeImageUrl } from "../lib/urlSafety";
import { formatAge, resolveAgeYears } from "../utils/formatAge";
import { decodeHtmlEntities } from "../utils/decodeHtmlEntities";
import { truncateAtWord } from "../utils/truncateAtWord";
import { getTraitDisplay } from "../lib/traitDisplay";
import { getChildFitChip } from "../lib/childCompatibility";
import { MapPinIcon } from "./Icons";
import {
  formatFitScore,
  getEvidenceLabels,
  getFitScoreScope,
  getShelterApartmentCaution,
  getTradeoffEvidenceItems,
  hasRealFitScore,
} from "../lib/matchPresentation";

const SAVED_KEY = "hooman_saved_dog_ids_v1";

function readSavedIds() {
  try {
    const raw = localStorage.getItem(SAVED_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function writeSavedIds(ids) {
  try {
    localStorage.setItem(SAVED_KEY, JSON.stringify(ids));
    window.dispatchEvent(new Event("hooman:saved_changed"));
  } catch {
    // Saving is best-effort when browser storage is unavailable.
  }
}

function isSavedId(id) {
  return readSavedIds().includes(String(id));
}

function toggleSavedId(id) {
  const sid = String(id);
  const ids = readSavedIds();
  const next = ids.includes(sid) ? ids.filter((x) => x !== sid) : [sid, ...ids];
  writeSavedIds(next);
  return next.includes(sid);
}

function matchTier(scorePct, breakdown) {
  if (!hasRealFitScore(scorePct, breakdown)) {
    return {
      label: "Quiz needed",
      className: "bg-white/90 text-[#183D35]",
    };
  }

  if (breakdown?.limitedInformation === true) {
    return {
      label: "Limited information",
      className: "bg-amber-100 text-amber-950",
    };
  }

  const n = Number(scorePct);

  if (n >= 85) return { label: "Strong potential fit", className: "bg-white text-[#183D35]" };
  if (n >= 70) return { label: "Good potential fit", className: "bg-white/90 text-[#183D35]" };
  return { label: "Potential fit", className: "bg-white/85 text-[#183D35]" };
}

function urgencyStyle(level) {
  switch (level) {
    case "Critical":
      return "bg-red-600 text-white";
    case "High":
      return "bg-orange-500 text-white";
    case "Urgent":
      return "bg-orange-500 text-white";
    case "Adopted":
      return "bg-emerald-600 text-white";
    default:
      return "bg-white/85 text-[#183D35]";
  }
}

function readableReason(reason) {
  const raw = String(reason || "").trim();
  if (!raw) return "";

  const map = {
    Size: "Matches your preferred size range",
    size: "Matches your preferred size range",
    "Energy Level": "Fits your preferred energy level",
    "energy level": "Fits your preferred energy level",
    Energy: "Fits your preferred energy level",
    energy: "Fits your preferred energy level",
    Age: "Fits the age range you selected",
    age: "Fits the age range you selected",
    Kids: "May work with your kid/home setup",
    kids: "May work with your kid/home setup",
    "Other pets": "Lines up with your pet preferences",
    "other pets": "Lines up with your pet preferences",
    "Potty training": "Potty-training status is considered",
    "potty training": "Potty-training status is considered",
    Allergies: "May fit allergy or shedding needs",
    allergies: "May fit allergy or shedding needs",
    Shedding: "Fits your shedding preference",
    shedding: "Fits your shedding preference",
    "Alone time": "May fit your weekday alone-time schedule",
    "alone time": "May fit your weekday alone-time schedule",
  };

  return map[raw] || raw;
}

function getCleanTopReasons(breakdown) {
  const incoming = Array.isArray(breakdown?.matchReasons)
    ? breakdown.matchReasons
    : Array.isArray(breakdown?.topReasons)
      ? breakdown.topReasons
      : [];

  return incoming
    .map(readableReason)
    .filter(Boolean)
    .filter((reason, index, arr) => arr.indexOf(reason) === index)
    .slice(0, 4);
}

function getCompatibilityCautions(breakdown) {
  return Array.isArray(breakdown?.compatibilityCautions)
    ? breakdown.compatibilityCautions.filter(Boolean)
    : [];
}

function compactCompatibilityCaution(caution) {
  const raw = String(caution || "").trim();
  const conflict = raw.match(/not compatible with ([^,.;]+)/i);

  return conflict ? `Not compatible with ${conflict[1]}` : raw;
}

function hasStructuredDogInfo(dog) {
  return Boolean(
    dog?.size ||
      dog?.age_years !== null ||
      dog?.age_text ||
      dog?.energy_level ||
      dog?.good_with_kids === true ||
      dog?.good_with_dogs === true ||
      dog?.good_with_cats === true ||
      dog?.potty_trained === true ||
      dog?.hypoallergenic === true ||
      dog?.description
  );
}

function getMatchState({ dog, scorePct, breakdown }) {
  const hasScore = hasRealFitScore(scorePct, breakdown);
  const limitedInformation = breakdown?.limitedInformation === true;
  const topReasons = getCleanTopReasons(breakdown);
  const cautions = getCompatibilityCautions(breakdown);
  const tradeoffs = getTradeoffEvidenceItems(breakdown, 1);
  const evidenceLabels = getEvidenceLabels(breakdown);
  const answeredCount = Number(breakdown?.answeredCount || 0);
  const scoreLabel = formatFitScore(scorePct);

  if (
    answeredCount === 1 &&
    breakdown?.activePreferenceIds?.[0] === "size_preference"
  ) {
    const sizeEvidence = breakdown?.contributions?.find(
      (contribution) => contribution.questionId === "size_preference"
    );
    const confirmedSize = String(dog?.size || "").trim();
    return {
      kind: "criterion_match",
      eyebrow: "Your selected size",
      headline: dog?.name || "This dog",
      subhead: confirmedSize
        ? `Size match · ${confirmedSize}`
        : "Size not listed · Unverified",
      reasonsTitle: "Your size preference",
      reasons: [],
      cautions,
      tradeoffs,
      evidenceLabels,
      note: "Answer a few more questions for a fuller lifestyle fit assessment.",
      pillText: confirmedSize && sizeEvidence
        ? `Size match · ${confirmedSize}`
        : "Size not listed · Unverified",
      showScoreCircle: false,
    };
  }

  if (hasScore) {
    return {
      kind: "match",
      eyebrow: "Why this dog may fit",
      headline: dog?.name || "This dog",
      subhead: limitedInformation
        ? `${scoreLabel} · Limited listing information`
        : scoreLabel,
      reasonsTitle: "Why this dog may fit your lifestyle",
      reasons: topReasons,
      cautions,
      tradeoffs,
      evidenceLabels,
      note: limitedInformation
        ? "This score uses the dog details currently available, but several active preferences could not be assessed."
        : topReasons.length
          ? "These reasons are based on your quiz answers and available rescue/shelter info."
          : "We found a possible fit, but there are not enough confirmed details for specific highlights yet.",
      pillText: limitedInformation
        ? `${scoreLabel} · Limited listing information`
        : scoreLabel,
      showScoreCircle: true,
    };
  }

  if (answeredCount <= 0 || breakdown?.emptyReason === "no_quiz_answers") {
    return {
      kind: "quiz_needed",
      eyebrow: "Match details",
      headline: "Not enough match info yet",
      subhead: "Answer the quiz to unlock better lifestyle matches for this dog.",
      reasonsTitle: "What the quiz compares",
      reasons: [
        "Size, age, and energy preferences",
        "Home setup, stairs, and alone-time needs",
        "Kids, cats, dogs, and other pet compatibility",
      ],
      cautions,
      note: "For now, this is a browse suggestion. It is not a true lifestyle match score yet.",
      pillText: "Quiz needed",
      showScoreCircle: false,
    };
  }

  if (!hasStructuredDogInfo(dog)) {
    return {
      kind: "limited_info",
      eyebrow: "Match details",
      headline: "Limited dog info available",
      subhead: "This dog may still be a great fit, but the listing does not include enough structured details yet.",
      reasonsTitle: "What would improve this match",
      reasons: [
        "More details about energy level",
        "More info about kids, cats, or other dogs",
        "More notes about home setup and routine",
      ],
      cautions,
      note: "We avoid guessing when rescue/shelter info is limited.",
      pillText: "Info limited",
      showScoreCircle: false,
    };
  }

  return {
    kind: "more_info_needed",
    eyebrow: "Match details",
    headline: "More quiz info needed",
    subhead: "Answer a few more questions so we can compare this dog against your lifestyle.",
    reasonsTitle: "We’ll compare",
    reasons: [
      "Lifestyle and activity level",
      "Home setup and daily routine",
      "Pet, kid, and experience preferences",
    ],
    cautions,
    note: "A real match score needs both your quiz answers and available dog details.",
    pillText: "More info needed",
    showScoreCircle: false,
  };
}

function displayLocation(dog) {
  return getDogSourceLocation(dog, "Apply through listing organization");
}

function shelterName(dog) {
  return getDogSourceName(dog);
}

function displayBreed(dog) {
  return dog?.breed || "Mixed breed";
}

function dogPhotoAlt(dog) {
  const name = dog?.name || "Unnamed dog";
  const breed = displayBreed(dog);
  const source = shelterName(dog);
  return source
    ? `${name}, adoptable ${breed} from ${source}`
    : `${name}, adoptable ${breed}`;
}

function buildDescription(dog) {
  const raw =
    dog?.description ||
    dog?.bio ||
    dog?.placement_note ||
    dog?.notes ||
    "";

  const clean = decodeHtmlEntities(raw).replace(/\s+/g, " ").trim();

  if (!clean) {
    const bits = [];
    if (dog?.energy_level) bits.push(`${dog.energy_level.toLowerCase()} energy`);
    if (dog?.good_with_dogs === true) bits.push("dog-friendly");
    if (dog?.good_with_cats === true) bits.push("cat-friendly");
    if (dog?.potty_trained === true) bits.push("potty trained");

    return bits.length
      ? `A ${bits.join(", ")} dog who could be a strong fit.`
      : "Tap to learn more about this dog's personality and adoption details.";
  }

  return clean.length > 120 ? `${clean.slice(0, 117)}...` : clean;
}

const FIT_CHIP_FIELDS = [
  { structuredKey: "good_with_dogs", bioKey: "bio_good_with_dogs", label: "good with dogs" },
  { structuredKey: "good_with_cats", bioKey: "bio_good_with_cats", label: "good with cats" },
  { structuredKey: "good_with_kids", bioKey: "bio_good_with_kids", label: "good with kids", childCompatibility: true },
  { structuredKey: "potty_trained", bioKey: "bio_potty_trained", label: "potty trained" },
];

function capitalizeFirst(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Confirmed chips come only from structured shelter fields explicitly true;
// estimated chips come only from the existing bio-derived fallback fields,
// reusing the same source-priority rule DogDetail.jsx uses (never inventing
// a new one). Negative/unknown traits are omitted rather than shown.
function buildFitChips(dog) {
  const chips = [];

  for (const field of FIT_CHIP_FIELDS) {
    if (field.childCompatibility) {
      const childChip = getChildFitChip(dog);
      if (childChip) chips.push(childChip);
      continue;
    }

    const trait = getTraitDisplay({
      structuredValue: dog?.[field.structuredKey],
      bioValue: dog?.[field.bioKey],
    });

    if (!trait.estimated && trait.value === "Yes") {
      chips.push({ label: capitalizeFirst(field.label), confirmed: true });
    } else if (trait.estimated && ["Yes", "Most likely", "May do well"].includes(trait.value)) {
      chips.push({ label: `Likely ${field.label}`, confirmed: false });
    } else if (trait.estimated && ["Selective with dogs", "Needs to be the only dog", "Older children only"].includes(trait.value)) {
      chips.push({ label: trait.value, confirmed: false });
    }
  }

  return chips.slice(0, 3);
}

function PlaceholderPhoto({ name }) {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center bg-gradient-to-br from-[#eee8da] to-[#dfe7d7] text-center">
      <div className="text-3xl" aria-hidden="true">🐶</div>
      <div className="mt-2 px-3 text-xs font-black uppercase tracking-[0.18em] text-[#6F6A66]">
        {name || "Dog photo"}
      </div>
    </div>
  );
}

// An external organization link cannot be nested inside a profile anchor.
function ProfileCard({ website, name, children, ...props }) {
  if (!website) return <Link {...props}>{children}</Link>;
  return (
    <div className={props.className + " relative"}>
      <Link to={props.to} state={props.state} aria-label={`View ${name}'s profile`}
        className="absolute inset-0 z-10 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2" />
      {children}
    </div>
  );
}

export default function DogCard({
  dog,
  scorePct = null,
  breakdown = null,
  showMatch = false,
  sessionId = null,
  variant = "grid",
  rank = null,
}) {
  const [openModal, setOpenModal] = useState(false);
  const [saved, setSaved] = useState(() => isSavedId(dog?.id));
  const [imageFailed, setImageFailed] = useState(false);
  const [saveAnnouncement, setSaveAnnouncement] = useState("");

  const urgency = dog?.urgency_level || "Standard";
  const rawImgSrc = useMemo(
    () => [dog?.photo_url, dog?.image_url, dog?.photo, dog?.image, dog?.primary_photo_url]
      .map((url) => normalizeImageUrl(url, { allowRelative: false }))
      .find(Boolean) || "",
    [dog?.image, dog?.image_url, dog?.photo, dog?.photo_url, dog?.primary_photo_url]
  );
  const imgSrc = imageFailed ? "" : rawImgSrc;
  const imgAlt = dogPhotoAlt(dog);
  const cardVariant = showMatch ? "match" : variant;
  const shelterApartmentCaution = getShelterApartmentCaution(dog);

  const matchState = useMemo(
    () => getMatchState({ dog, scorePct, breakdown }),
    [dog, scorePct, breakdown]
  );
  const fitScoreScope = useMemo(
    () => getFitScoreScope(breakdown),
    [breakdown]
  );

  const tier = useMemo(
    () => (showMatch ? matchTier(scorePct, breakdown) : null),
    [showMatch, scorePct, breakdown]
  );

  const ageLabel = useMemo(() => {
    const formatted = formatAge(resolveAgeYears(dog?.age_years, dog?.age_text));
    if (formatted && formatted !== "Unknown") return formatted;
    if (dog?.age_text) return dog.age_text;
    return "";
  }, [dog?.age_years, dog?.age_text]);

  const descriptionPreview = useMemo(() => buildDescription(dog), [dog]);
  const fitChips = useMemo(() => buildFitChips(dog), [dog]);
  const fullName = dog?.name || "Unnamed";
  const website = getListingWebsite(dog);
  const attribution = website
    ? <a href={website} target="_blank" rel="noreferrer" className="relative z-20 underline underline-offset-2">{shelterName(dog)}</a>
    : shelterName(dog);
  const compactName = truncateAtWord(fullName, 16);
  const cardName = truncateAtWord(fullName, 18);
  const savedName = truncateAtWord(fullName, 18);

  const dogLink = useMemo(() => {
    const base = `/dog/${dog?.id}`;
    const params = new URLSearchParams();
    if (sessionId) params.set("session", sessionId);
    if (showMatch && sessionId) params.set("from", "results");
    else if (cardVariant === "saved") params.set("from", "saved");
    else params.set("from", "dogs");
    const search = params.toString() ? `?${params.toString()}` : "";
    return `${base}${search}`;
  }, [cardVariant, dog?.id, sessionId, showMatch]);

  const linkState = useMemo(() => {
    if (!showMatch) return null;

    return {
      fromQuiz: true,
      sessionId: sessionId || null,
      match: { scorePct, breakdown },
    };
  }, [showMatch, sessionId, scorePct, breakdown]);

  useEffect(() => {
    const sync = () => setSaved(isSavedId(dog?.id));

    window.addEventListener("storage", sync);
    window.addEventListener("hooman:saved_changed", sync);

    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener("hooman:saved_changed", sync);
    };
  }, [dog?.id]);

  useEffect(() => {
    setImageFailed(false);
  }, [dog?.id, rawImgSrc]);

  function closeModal() {
    setOpenModal(false);
  }

  function onToggleSaved(e) {
    e.preventDefault();
    e.stopPropagation();

    const nextSaved = toggleSavedId(dog?.id);
    setSaved(nextSaved);
    setSaveAnnouncement(
      nextSaved
        ? `${fullName} saved to your dogs.`
        : `${fullName} removed from your saved dogs.`
    );
  }

  const heartButton = (
    <button
      type="button"
      onClick={onToggleSaved}
      className={[
        website ? "relative z-20" : "",
        "hf-save-button inline-flex shrink-0 items-center justify-center gap-1.5 rounded-full font-black shadow-sm backdrop-blur transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F3C982]",
        cardVariant === "saved"
          ? "h-9 w-9 text-lg"
          : cardVariant === "match"
            ? saved
              ? "min-h-11 px-3 text-base"
              : "h-11 w-11 text-xl"
            : "h-8 w-8 text-base sm:h-9 sm:w-9 sm:text-lg",
        saved
          ? "bg-white text-rose-600"
          : "bg-black/35 text-white ring-1 ring-white/30 hover:bg-white hover:text-[#183D35]",
      ].join(" ")}
      aria-label={saved ? `Remove ${fullName} from saved dogs` : `Save ${fullName}`}
      aria-pressed={saved}
      data-saved={saved ? "true" : "false"}
      title={saved ? "Saved" : "Save"}
    >
      <span className="hf-save-heart" aria-hidden="true">{saved ? "♥" : "♡"}</span>
      {cardVariant === "match" && saved ? (
        <span className="text-[10px] uppercase tracking-[0.12em]">Saved</span>
      ) : null}
    </button>
  );

  const modals = (
    <>
      {openModal
        ? createPortal(
            <div
              className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 px-4 py-5 backdrop-blur-sm"
              onMouseDown={closeModal}
            >
              <div
                className="relative max-h-[88vh] w-full max-w-md overflow-y-auto rounded-[2rem] bg-[#f5f1e9] p-5 shadow-2xl ring-1 ring-white/25 sm:max-w-lg sm:p-6"
                onMouseDown={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  className="absolute right-4 top-4 inline-flex h-10 w-10 items-center justify-center rounded-full bg-white text-lg font-semibold text-[#6F6A66] shadow-sm ring-1 ring-[#183D35]/5 hover:bg-[#EFE8DC] hover:text-[#183D35]"
                  onClick={closeModal}
                  aria-label="Close"
                >
                  ×
                </button>

                <div className="pr-12">
                  <div className="text-[10px] font-black uppercase tracking-[0.28em] text-[#6F6A66]">
                    {matchState.eyebrow}
                  </div>

                  <h2 className="mt-2 font-['Fraunces',serif] text-[2rem] font-semibold leading-[1.05] text-[#183D35] sm:text-4xl">
                    {matchState.headline}
                  </h2>

                  <p className="mt-3 text-sm font-semibold leading-6 text-[#6F6A66]">
                    {matchState.subhead}
                  </p>
                  {shelterApartmentCaution ? (
                    <p className="mt-3 rounded-xl border border-amber-400 bg-amber-50 px-3 py-2 text-sm font-semibold leading-5 text-amber-950" role="note">
                      <span className="font-black">Shelter apartment note:</span> {shelterApartmentCaution}
                    </p>
                  ) : null}
                </div>

                <div className="mt-5 border-t border-[#183D35]/10 pt-5">
                  {matchState.cautions?.length ? (
                    <div className="mb-5 rounded-2xl border-2 border-amber-500 bg-amber-50 px-4 py-3 text-sm font-bold leading-5 text-amber-950" role="alert">
                      <div className="text-[11px] font-black uppercase tracking-[0.18em] text-amber-800">
                        Important compatibility caution
                      </div>
                      <ul className="mt-2 space-y-1.5">
                        {matchState.cautions.map((caution) => (
                          <li key={caution}>{caution}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  <div className="text-[11px] font-black uppercase tracking-[0.2em] text-[#6F6A66]">
                    {matchState.reasonsTitle}
                  </div>

                  {matchState.reasons.length ? (
                    <ul className="mt-4 space-y-2.5">
                      {matchState.reasons.map((reason) => (
                        <li
                          key={reason}
                          className="flex gap-2.5 rounded-2xl border border-[#183D35]/10 bg-white/70 px-3.5 py-3 text-sm font-semibold leading-5 text-[#183D35] shadow-sm"
                        >
                          <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#dfe7d7] text-[11px] text-[#183D35]">
                            ✓
                          </span>
                          <span>{reason}</span>
                        </li>
                      ))}
                    </ul>
                  ) : null}

                  <p className="mt-4 rounded-2xl bg-white/50 px-4 py-3 text-xs font-medium leading-5 text-[#6F6A66] ring-1 ring-[#183D35]/5">
                    {matchState.note}
                  </p>
                </div>

                <div className="mt-5 grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto]">
                  <Link
                    to={dogLink}
                    state={linkState}
                    className="inline-flex items-center justify-center rounded-2xl border border-[#183D35]/15 bg-white px-5 py-3 text-xs font-black uppercase tracking-[0.14em] text-[#183D35] hover:bg-[#EFE8DC]"
                    onClick={(e) => e.stopPropagation()}
                  >
                    View profile
                  </Link>

                  <button
                    type="button"
                    className="inline-flex items-center justify-center rounded-2xl bg-[#183D35] px-5 py-3 text-xs font-black uppercase tracking-[0.14em] text-[#F3C982] hover:bg-[#12332C]"
                    onClick={closeModal}
                  >
                    Close
                  </button>
                </div>
              </div>
            </div>,
            document.body
          )
        : null}
    </>
  );

  if (cardVariant === "saved") {
    return (
      <>
        <article className="group relative flex min-w-0 flex-col overflow-hidden rounded-[1.15rem] border border-[#176A8D]/10 bg-[#FFFCF7] shadow-sm transition hover:-translate-y-0.5 hover:shadow-md sm:rounded-[1.5rem]">
          <ProfileCard website={website} name={fullName}
            to={dogLink}
            state={linkState}
            aria-label={`View ${fullName}'s profile`}
            className="flex min-w-0 flex-1 flex-col focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2690C0]"
          >
          <div className="relative aspect-[4/3] w-full overflow-hidden bg-[#EFE8DC]">
            {imgSrc ? (
              <img
                src={imgSrc}
                alt={imgAlt}
                className="h-full w-full object-cover object-[50%_30%] transition duration-500 group-hover:scale-[1.035]"
                loading="lazy"
                onError={() => setImageFailed(true)}
              />
            ) : (
              <PlaceholderPhoto name={dog?.name} />
            )}

            <div className="absolute inset-x-0 top-0 h-14 bg-gradient-to-b from-black/30 to-transparent" aria-hidden="true" />
            {urgency !== "Standard" ? (
              <span
                className={[
                  "absolute left-2 top-2 rounded-full px-2 py-1 text-[8px] font-extrabold uppercase tracking-[0.1em] shadow-sm sm:left-2.5 sm:top-2.5",
                  urgencyStyle(urgency),
                ].join(" ")}
              >
                {urgency}
              </span>
            ) : null}
          </div>

          <div className="flex min-w-0 flex-1 flex-col p-2.5 sm:p-3.5">
            <h3 className="overflow-hidden text-ellipsis whitespace-nowrap font-['Inter',sans-serif] text-base font-extrabold leading-tight tracking-[-0.025em] text-[#123D56] sm:text-xl">
              {savedName}
            </h3>

            <p className="mt-1 line-clamp-2 min-h-8 text-[10px] font-semibold leading-4 text-[#526B78] sm:text-xs">
              {[ageLabel, displayBreed(dog), dog?.size].filter(Boolean).join(" · ") || "Details not listed"}
            </p>
            <p className="mt-1 truncate text-[10px] font-semibold leading-4 text-[#526B78]" title={displayLocation(dog)}>
              <MapPinIcon className="mr-1 inline-block h-3 w-3 align-[-2px]" />{displayLocation(dog)}
            </p>
            <p className="mt-1 truncate border-t border-[#123D56]/8 pt-1.5 text-[9px] font-bold leading-4 text-[#6F6A66] sm:text-[10px]" title={shelterName(dog)}>
              {attribution}
            </p>
          </div>
          </ProfileCard>
          <div className="absolute right-2 top-2 sm:right-2.5 sm:top-2.5">{heartButton}</div>
          <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
            {saveAnnouncement}
          </span>
        </article>

        {modals}
      </>
    );
  }

  if (cardVariant === "match") {
    const primaryReason = matchState.reasons?.[0] || "";
    const locationLabel = displayLocation(dog);

    return (
      <>
        <article
          aria-label={`${fullName} match result`}
          className="hf-result-card group relative flex min-w-0 flex-col overflow-hidden rounded-[1.65rem] bg-[#FFFCF7] shadow-[0_12px_34px_rgba(18,61,86,0.10)] ring-1 ring-[#176A8D]/10 transition duration-300 hover:-translate-y-1 hover:shadow-[0_20px_48px_rgba(18,61,86,0.14)] focus-within:ring-2 focus-within:ring-[#2690C0] focus-within:ring-offset-2 focus-within:ring-offset-[#FFF9EF]"
          style={{ "--hf-result-delay": `${Math.min(Math.max((rank || 1) - 1, 0), 5) * 55}ms` }}
        >
          <div className="relative aspect-[16/10] w-full overflow-hidden bg-[#EFE8DC] sm:aspect-[4/3]">
            {imgSrc ? (
              <img
                src={imgSrc}
                alt={imgAlt}
                className="hf-result-photo h-full w-full object-cover object-[50%_30%] transition duration-500 group-hover:scale-[1.025]"
                loading="lazy"
                onError={() => setImageFailed(true)}
              />
            ) : (
              <PlaceholderPhoto name={dog?.name} />
            )}

            <div className="absolute inset-x-0 top-0 h-20 bg-gradient-to-b from-black/45 to-transparent" aria-hidden="true" />

            <div className="pointer-events-none absolute left-3 right-[4.75rem] top-3 flex items-start justify-between gap-2">
              <div className="flex min-w-0 flex-wrap gap-2">
                {urgency !== "Standard" ? (
                  <span
                    className={[
                      "inline-flex min-h-7 items-center rounded-full px-3 py-1 text-[10px] font-black uppercase tracking-[0.13em] shadow-sm",
                      urgencyStyle(urgency),
                    ].join(" ")}
                  >
                    {urgency}
                  </span>
                ) : null}
              </div>

            </div>

            <div className="absolute right-3 top-3">{heartButton}</div>
          </div>

          <div className="flex flex-1 flex-col p-4 sm:p-5">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 className="font-['Inter',sans-serif] text-[1.75rem] font-extrabold leading-[1.04] tracking-[-0.04em] text-[#123D56] sm:text-[2rem]">
                  {fullName}
                </h2>
              </div>
            </div>

            <p className="mt-1.5 text-sm font-semibold leading-5 text-[#6F6A66]">
              {[ageLabel, displayBreed(dog), dog?.size].filter(Boolean).join(" · ")}
            </p>

            <p className="mt-1 text-xs leading-5 text-[#526B78]">
              <MapPinIcon className="mr-1 inline-block h-3.5 w-3.5 align-[-2px]" />{locationLabel}
              <span className="mx-1.5 text-[#2690C0]" aria-hidden="true">·</span>
              <span>{attribution}</span>
            </p>

            {showMatch && tier ? (
              <section
                className="mt-3 rounded-2xl bg-[#E8F6FB] px-3.5 py-3"
                aria-label={[tier.label, matchState.subhead, formatFitScore(scorePct), fitScoreScope.prominent].filter(Boolean).join(". ")}
              >
                <p className="font-['Inter',sans-serif] text-[15px] font-extrabold leading-5 tracking-[-0.02em] text-[#123D56]">
                  {tier.label}
                </p>
                <p className="mt-1 text-[11px] font-semibold text-[#526B78]">
                  {matchState.kind === "match" ? formatFitScore(scorePct) : matchState.pillText}
                </p>
              </section>
            ) : null}

            {breakdown?.limitedInformation === true ? (
              <p className="mt-3 rounded-xl bg-amber-50 px-3 py-2 text-xs font-bold leading-5 text-amber-950 ring-1 ring-amber-300">
                Limited listing information — some active preferences could not be assessed.
              </p>
            ) : null}

            {shelterApartmentCaution ? (
              <p className="mt-3 rounded-xl border border-amber-400 bg-amber-50 px-3 py-2 text-sm font-semibold leading-5 text-amber-950" role="note">
                <span className="font-black">Shelter apartment note:</span> {shelterApartmentCaution}
              </p>
            ) : null}

            {primaryReason ? (
              <div className="mt-3 text-sm leading-5 text-[#183D35]">
                <p className="font-semibold">{primaryReason}</p>
              </div>
            ) : (
              <p className="mt-3 line-clamp-2 text-sm leading-6 text-[#6F6A66]">
                {descriptionPreview}
              </p>
            )}

            {matchState.evidenceLabels?.length ? (
              <div className="mt-2.5 flex flex-wrap gap-x-3 gap-y-1" aria-label="Match evidence sources">
                {matchState.evidenceLabels.map((label) => (
                  <span
                    key={label}
                    className="inline-flex min-h-6 items-center text-[11px] font-bold leading-4 text-[#527166]"
                  >
                    <span aria-hidden="true" className="mr-1.5 h-1.5 w-1.5 rounded-full bg-[#C79A36]" />
                    {label}
                  </span>
                ))}
              </div>
            ) : null}

            {matchState.cautions?.length ? (
              <div
                className="mt-3 rounded-xl border-l-4 border-amber-500 bg-amber-50 px-3 py-2.5 text-sm font-bold leading-5 text-amber-950"
                role="alert"
              >
                <div className="text-[11px] font-black uppercase tracking-[0.14em] text-amber-800">
                  Important compatibility caution
                </div>
                <ul className="mt-1 space-y-1">
                  {matchState.cautions.map((caution) => (
                    <li key={caution} title={caution} aria-label={caution}>
                      {compactCompatibilityCaution(caution)}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {matchState.tradeoffs?.length ? (
              <div className="mt-3 rounded-xl bg-[#F5F1E9] px-3 py-2.5 text-sm leading-5 text-[#6F6A66]">
                <div className="text-[11px] font-black uppercase tracking-[0.14em] text-[#183D35]">
                  Thing to consider
                </div>
                <p className="mt-1 font-semibold">{matchState.tradeoffs[0].explanation}</p>
                <p className="mt-1 text-[11px] font-bold text-[#527166]">{matchState.tradeoffs[0].sourceLabel}</p>
              </div>
            ) : null}

            <div className="mt-auto pt-4">
              <Link
                to={dogLink}
                state={linkState}
                className="inline-flex min-h-12 w-full items-center justify-center rounded-full bg-[#176A8D] px-5 py-3 text-sm font-bold text-white shadow-[0_5px_14px_rgba(23,106,141,0.18)] transition hover:bg-[#123D56] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2690C0]"
                aria-label={`View profile for ${fullName}`}
              >
                Meet {compactName}
              </Link>
            </div>

            <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
              {saveAnnouncement}
            </span>
          </div>
        </article>

        {modals}
      </>
    );
  }

  const metaLine = [ageLabel, displayBreed(dog), dog?.size].filter(Boolean).join(" · ");
  const mobileMetaLine = [ageLabel, dog?.size].filter(Boolean).join(" · ");

  return (
    <>
      <ProfileCard website={website} name={fullName}
        to={dogLink}
        state={linkState}
        className="group relative aspect-square min-w-0 overflow-hidden rounded-2xl border border-[#183D35]/10 bg-[#EFE8DC] shadow-sm transition hover:-translate-y-0.5 hover:shadow-md sm:aspect-auto sm:h-full sm:bg-white sm:flex sm:flex-col sm:items-stretch sm:rounded-[1.5rem] sm:duration-300 sm:hover:shadow-xl"
      >
        {/* The mobile card is a compact photo tile. Tablet and desktop keep the existing 4:3 card image. */}
        <div className="absolute inset-0 overflow-hidden bg-[#EFE8DC] sm:relative sm:inset-auto sm:aspect-[4/3] sm:h-auto sm:w-full">
          {imgSrc ? (
            <img
              src={imgSrc}
              alt={imgAlt}
              className="h-full w-full object-cover object-[50%_30%] transition duration-500 group-hover:scale-[1.035]"
              loading="lazy"
              onError={() => setImageFailed(true)}
            />
          ) : (
            <PlaceholderPhoto name={dog?.name} />
          )}

          <div className="absolute inset-x-0 top-0 h-16 bg-gradient-to-b from-black/35 to-transparent sm:h-20" />
          <div className="absolute inset-x-0 bottom-0 h-[62%] bg-gradient-to-t from-[#123D56]/95 via-[#123D56]/52 to-transparent sm:hidden" />

          <div className="absolute left-2 right-2 top-2 flex items-start justify-between gap-1.5 sm:left-2.5 sm:right-2.5 sm:top-2.5 sm:gap-2">
            <div className="flex min-w-0 flex-wrap gap-1">
              {urgency !== "Standard" ? (
                <span
                  className={[
                    "inline-flex items-center rounded-full px-1.5 py-0.5 text-[7px] font-black uppercase tracking-[0.1em] shadow-sm sm:px-2.5 sm:py-1 sm:text-[10px] sm:tracking-[0.14em]",
                    urgencyStyle(urgency),
                  ].join(" ")}
                >
                  {urgency}
                </span>
              ) : null}
            </div>

            {heartButton}
          </div>

          <div className="absolute inset-x-0 bottom-0 p-3 text-white sm:hidden">
            <h2 aria-label={fullName} className="hf-browse-card-title !text-white overflow-hidden whitespace-nowrap font-['Inter',sans-serif] text-[1.2rem] font-extrabold leading-tight tracking-[-0.035em] drop-shadow-sm">
              {compactName}
            </h2>

            {mobileMetaLine ? (
              <p className="mt-1 truncate text-xs font-semibold leading-4 text-white/95">
                {mobileMetaLine}
              </p>
            ) : null}
            <p className="mt-0.5 truncate text-[9px] font-semibold leading-4 text-white/80">{attribution}</p>
          </div>
        </div>

        {/* Full details remain in the roomier tablet and desktop card. */}
        <div className="hidden min-w-0 flex-1 sm:flex sm:flex-1 sm:flex-col sm:p-4">
          <p className="truncate text-[10px] font-black uppercase tracking-[0.18em] text-[#6F6A66]">
            {attribution}
          </p>

          <h2 className="mt-1 overflow-hidden whitespace-nowrap font-['Fraunces',serif] text-2xl font-semibold leading-none text-[#183D35] sm:text-3xl">
            {cardName}
          </h2>

          {metaLine ? (
            <p className="mt-1 text-sm leading-5 text-[#6F6A66]">{metaLine}</p>
          ) : null}

          {fitChips.length ? (
            <div className="mt-3 flex flex-wrap gap-1.5">
              {fitChips.map((chip) => (
                <span
                  key={chip.label}
                  className={[
                    "inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[10px] font-bold",
                    chip.confirmed
                      ? "bg-[#dfe7d7] text-[#183D35]"
                      : "bg-[#fbf0dc] text-[#8a6a2f]",
                  ].join(" ")}
                >
                  <span aria-hidden="true">{chip.confirmed ? "✓" : "~"}</span>
                  {chip.label}
                </span>
              ))}
            </div>
          ) : null}

          <div className="mt-auto pt-4">
            <span className="inline-flex min-h-10 w-full items-center justify-center rounded-full bg-[#183D35] px-4 py-2.5 text-xs font-black uppercase tracking-[0.14em] text-[#F3C982] transition group-hover:bg-[#12332C]">
              View Profile
            </span>
          </div>
        </div>
      </ProfileCard>

      {modals}
    </>
  );
}

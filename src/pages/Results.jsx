// src/pages/Results.jsx
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import DogCard from "../components/DogCard";
import DogGridSkeleton from "../components/DogGridSkeleton";
import SEO from "../components/SEO";
import SiteFooter from "../components/SiteFooter";
import SiteNavMenu from "../components/SiteNavMenu";

import {
  DEFAULT_RESULT_FILTERS,
  getActiveQuizSessionId,
  loadResultFilters,
  loadQuizResponses,
  saveResultFilters,
  setActiveQuizSessionId,
} from "../lib/quizStorage";
import { computeRankedMatches } from "../lib/matchingLogic";
import { filterDogItems } from "../lib/dogListFilters";
import {
  getNextVisibleDogCount,
  getVisibleDogItems,
  INITIAL_DOG_CARD_COUNT,
} from "../lib/incrementalDogRendering";
import { getDogSourceFilterId, getDogSourceName } from "../lib/dogSource";
import {
  getFitScoreScope,
  hasRealFitScore,
} from "../lib/matchPresentation";
import { trackQuizComplete, trackResultsView } from "../lib/googleAnalytics";
import { fetchAllPublicDogs } from "../lib/publicDogsQuery";
import { supabase } from "../lib/supabase";
import { getCompletionCounts, QUIZ_MODES } from "../lib/quizQuestions";

const AGE_OPTIONS = [
  { label: "All ages", value: "all" },
  { label: "Puppy", value: "puppy" },
  { label: "Adult", value: "adult" },
  { label: "Senior", value: "senior" },
];

const SIZE_OPTIONS = [
  { label: "All sizes", value: "all" },
  { label: "Small", value: "Small" },
  { label: "Medium", value: "Medium" },
  { label: "Large", value: "Large" },
];

const ENERGY_OPTIONS = [
  { label: "All energy", value: "all" },
  { label: "Low", value: "Low" },
  { label: "Moderate", value: "Moderate" },
  { label: "High", value: "High" },
];

const DOG_SELECT = `
  *,
  shelters (
    id,
    name,
    website,
    apply_url,
    logo_url,
    city,
    state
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

function getShelterId(dog) {
  return getDogSourceFilterId(dog) || "";
}

function getShelterName(dog) {
  return getDogSourceName(dog);
}

export default function Results() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const sessionFromUrl = searchParams.get("session") || "";
  const sessionId = sessionFromUrl || getActiveQuizSessionId();

  const [answersById, setAnswersById] = useState({});
  const [dogs, setDogs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [completedResultsSessionId, setCompletedResultsSessionId] = useState("");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [visibleMatchCount, setVisibleMatchCount] = useState(INITIAL_DOG_CARD_COUNT);
  const filtersRef = useRef(null);
  const [storedFilters, setStoredFilters] = useState(() => ({
    sessionId,
    values: loadResultFilters(sessionId),
  }));
  const filters = storedFilters.sessionId === sessionId
    ? storedFilters.values
    : loadResultFilters(sessionId);
  const {
    rescueFilter,
    stateFilter,
    ageFilter,
    sizeFilter,
    energyFilter,
    hypoOnly,
    pottyOnly,
    kidsOnly,
    catsOnly,
    dogsOnly,
  } = filters;
  const refineCompletion = getCompletionCounts(QUIZ_MODES.REFINE, answersById);
  const savedAnswersAreComplete = refineCompletion.total > 0 && refineCompletion.answered === refineCompletion.total;
  const isPersonalized = searchParams.get("personalization") === "complete" ||
    (!searchParams.has("personalization") && savedAnswersAreComplete);

  useEffect(() => {
    setStoredFilters((current) => current.sessionId === sessionId
      ? current
      : { sessionId, values: loadResultFilters(sessionId) });
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId || storedFilters.sessionId !== sessionId) return;
    saveResultFilters(sessionId, storedFilters.values);
  }, [sessionId, storedFilters]);

  useEffect(() => {
    if (!sessionId) return;

    setActiveQuizSessionId(sessionId);

    if (!sessionFromUrl) {
      const next = new URLSearchParams(searchParams);
      next.set("session", sessionId);
      setSearchParams(next, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionFromUrl, sessionId]);

  useEffect(() => {
    let mounted = true;

    async function run() {
      try {
        setLoading(true);
        setErr("");
        setCompletedResultsSessionId("");

        if (!sessionId) {
          setErr("Missing session id. Please return to the quiz.");
          return;
        }

        const { answersById: loadedAnswers } = await loadQuizResponses(sessionId);

        const publicDogs = await fetchAllPublicDogs(supabase, {
          select: DOG_SELECT,
        });
        if (!mounted) return;

        const safeAnswers = loadedAnswers || {};
        const essentialCompletion = getCompletionCounts(
          QUIZ_MODES.DEALBREAKERS,
          safeAnswers
        );

        setAnswersById(safeAnswers);
        setDogs(publicDogs);

        if (
          essentialCompletion.total > 0 &&
          essentialCompletion.answered === essentialCompletion.total
        ) {
          trackQuizComplete(sessionId);
          setCompletedResultsSessionId(sessionId);
        }
      } catch (e) {
        if (!mounted) return;
        setErr(e?.message || String(e));
      } finally {
        if (mounted) setLoading(false);
      }
    }

    run();

    return () => {
      mounted = false;
    };
  }, [sessionId]);

  useEffect(() => {
    if (
      loading ||
      err ||
      !sessionId ||
      completedResultsSessionId !== sessionId
    ) {
      return;
    }

    trackResultsView(sessionId);
  }, [completedResultsSessionId, err, loading, sessionId]);

  const rescueOptions = useMemo(() => {
    const map = new Map();

    dogs.forEach((dog) => {
      if (dog.urgency_level === "Adopted") return;

      const id = getShelterId(dog);
      const name = getShelterName(dog);

      if (!id) return;

      if (!map.has(id)) {
        map.set(id, {
          id,
          name,
          count: 0,
        });
      }

      map.get(id).count += 1;
    });

    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [dogs]);

  const stateOptions = useMemo(() => {
    const counts = new Map();
    dogs.forEach((dog) => {
      const state = String(dog?.placement_state || "").trim().toUpperCase();
      if (state) counts.set(state, (counts.get(state) || 0) + 1);
    });
    return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [dogs]);

  const rankedRows = useMemo(
    () => computeRankedMatches(dogs, answersById),
    [dogs, answersById]
  );

  const filteredRows = useMemo(() => {
    return filterDogItems(rankedRows, {
      rescueFilter,
      stateFilter,
      ageFilter,
      sizeFilter,
      energyFilter,
      hypoOnly,
      pottyOnly,
      kidsOnly,
      catsOnly,
      dogsOnly,
    }, (row) => row.dog);
  }, [
    rankedRows,
    rescueFilter,
    stateFilter,
    ageFilter,
    sizeFilter,
    energyFilter,
    hypoOnly,
    pottyOnly,
    kidsOnly,
    catsOnly,
    dogsOnly,
  ]);

  useEffect(() => {
    setVisibleMatchCount(INITIAL_DOG_CARD_COUNT);
  }, [
    rescueFilter,
    stateFilter,
    ageFilter,
    sizeFilter,
    energyFilter,
    hypoOnly,
    pottyOnly,
    kidsOnly,
    catsOnly,
    dogsOnly,
  ]);

  const visibleRows = useMemo(
    () => getVisibleDogItems(filteredRows, visibleMatchCount),
    [filteredRows, visibleMatchCount]
  );

  const scoredResult = rankedRows.find((row) => hasRealFitScore(row.scorePct, row.breakdown));
  const fitScoreScope = getFitScoreScope(scoredResult?.breakdown);

  const activeFilterCount = [
    rescueFilter !== "all",
    stateFilter !== "all",
    ageFilter !== "all",
    sizeFilter !== "all",
    energyFilter !== "all",
    hypoOnly,
    pottyOnly,
    kidsOnly,
    catsOnly,
    dogsOnly,
  ].filter(Boolean).length;

  function setFilter(name, nextValue) {
    setStoredFilters((current) => {
      const currentValues = current.sessionId === sessionId
        ? current.values
        : loadResultFilters(sessionId);
      const value = typeof nextValue === "function"
        ? nextValue(currentValues[name])
        : nextValue;

      return {
        sessionId,
        values: { ...currentValues, [name]: value },
      };
    });
  }

  function resetFilters() {
    setStoredFilters({
      sessionId,
      values: { ...DEFAULT_RESULT_FILTERS },
    });
  }

  function toggleFilters() {
    setFiltersOpen((current) => {
      const next = !current;
      if (next) {
        window.requestAnimationFrame(() => {
          filtersRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
        });
      }
      return next;
    });
  }

  function goEditQuiz() {
    navigate(
      `/quiz?session=${encodeURIComponent(sessionId)}&mode=${QUIZ_MODES.DEALBREAKERS}&edit=1`
    );
  }

  function goRefineQuiz() {
    navigate(
      `/quiz?session=${encodeURIComponent(sessionId)}&mode=${QUIZ_MODES.REFINE}`
    );
  }

  function startPersonalizeQuiz() {
    goRefineQuiz();
  }

  return (
    <div className="hf-blue-page min-h-screen overflow-x-hidden bg-[#f5f1e9] font-['Inter',sans-serif] text-[#183D35]">
      <SEO
        title="Your Dog Adoption Matches | Hooman Finder"
        description="View your ranked Hooman Finder dog adoption matches based on your quiz answers and available shelter and rescue dog details."
        canonicalPath="/results"
        ogImage="/home-hero-dogs.jpg"
        ogImageAlt="Dog adoption matches from Hooman Finder"
        noindex
      />
      <header className="hf-blue-site-header sticky top-0 z-50 border-b border-[#C7D4BB]/60 bg-[#F5F1E9]/95 backdrop-blur">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-2.5 sm:px-6 lg:px-8">
          <Link
            to="/"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-[#176A8D]/20 bg-white p-1.5"
            aria-label="Go to Hooman Finder homepage"
          >
            <img
              src="/logo-180.png"
              alt="Hooman Finder"
              width="180"
              height="163"
              decoding="async"
              className="h-full w-full object-contain"
              onError={(e) => {
                e.currentTarget.style.visibility = "hidden";
              }}
            />
          </Link>

          <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
            <button
              type="button"
              onClick={goEditQuiz}
              className="inline-flex min-h-11 shrink-0 items-center whitespace-nowrap rounded-full border border-[#176A8D]/20 bg-white px-3 py-2 text-[10px] font-bold uppercase tracking-[0.1em] text-[#123D56] transition hover:bg-[#E8F6FB] sm:px-4 sm:text-[11px]"
            >
              Edit quiz
            </button>

            <button
              type="button"
              onClick={toggleFilters}
              aria-label="Filters"
              aria-expanded={filtersOpen}
              aria-controls="result-filters"
              className="inline-flex min-h-11 shrink-0 items-center whitespace-nowrap rounded-full bg-[#176A8D] px-3 py-2 text-[10px] font-bold uppercase tracking-[0.1em] text-white shadow-sm transition hover:bg-[#123D56] sm:px-4 sm:text-[11px]"
            >
              Filters
              {activeFilterCount > 0 ? (
                <span
                  aria-hidden="true"
                  className="ml-2 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-white px-1.5 text-[10px] text-[#123D56]"
                >
                  {activeFilterCount}
                </span>
              ) : null}
            </button>
            <SiteNavMenu />
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-7xl px-3.5 pb-7 pt-2 sm:px-6 sm:py-5 lg:px-8">
        <section data-site-reveal className="hf-results-intro border-b border-[#183D35]/12 pb-3 pt-0 sm:pb-4">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[10px] font-extrabold uppercase tracking-[0.14em] text-[#8C6843] sm:text-[11px]">
              {isPersonalized ? "Personalized matches" : "Initial matches"}
            </p>
            {!loading && !err ? (
              <p className="hf-results-count shrink-0 text-right text-xs font-bold" aria-live="polite">
                {filteredRows.length} {filteredRows.length === 1 ? "dog" : "dogs"}
              </p>
            ) : null}
          </div>

          <h1 className="mt-1 max-w-2xl font-['Inter',sans-serif] text-[1.85rem] font-extrabold leading-[1.05] tracking-[-0.045em] text-[#123D56] sm:text-5xl">
            Meet your kind of dog.
          </h1>

          <p className="mt-1 max-w-2xl text-[12px] font-medium leading-[1.45] text-[#526B78] sm:text-sm sm:leading-6">
            {isPersonalized
              ? "Based on the lifestyle answers you shared and available dog information."
              : "A first look based on your answers so far and available dog information."}
          </p>

          {!isPersonalized ? (
            <div className="mt-2.5 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-[1.2rem] bg-[#E8F6FB] px-3 py-2.5 sm:max-w-2xl sm:px-4">
              <div className="min-w-0">
                <div className="flex items-center justify-between gap-2 text-[11px] leading-4 sm:text-xs">
                  <p className="font-bold text-[#123D56]">Lifestyle profile</p>
                  <p className="shrink-0 font-semibold text-[#526B78]">
                    {refineCompletion.answered} of {refineCompletion.total}
                  </p>
                </div>
                <div
                  className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-[#123D56]/10"
                  role="progressbar"
                  aria-label="Lifestyle questionnaire progress"
                  aria-valuemin={0}
                  aria-valuemax={refineCompletion.total}
                  aria-valuenow={refineCompletion.answered}
                  aria-valuetext={`${refineCompletion.answered} of ${refineCompletion.total} lifestyle questions answered`}
                >
                  <div
                    className="h-full rounded-full bg-[#2690C0] transition-[width] duration-300"
                    style={{ width: `${refineCompletion.total ? (refineCompletion.answered / refineCompletion.total) * 100 : 0}%` }}
                  />
                </div>
              </div>
              <button
                type="button"
                onClick={startPersonalizeQuiz}
                className="inline-flex min-h-10 items-center justify-center whitespace-nowrap rounded-full bg-[#176A8D] px-3 text-[11px] font-bold text-white transition hover:bg-[#123D56] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2690C0] sm:px-4 sm:text-xs"
              >
                Refine my matches
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={startPersonalizeQuiz}
              className="mt-2 inline-flex min-h-10 items-center justify-center rounded-full border border-[#176A8D]/25 bg-white px-3.5 text-xs font-bold text-[#123D56] transition hover:bg-[#E8F6FB] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2690C0]"
            >
              Review lifestyle answers
            </button>
          )}

          <p className="mt-2 max-w-2xl text-[11px] leading-[1.45] text-[#526B78] sm:text-xs">
            Listing details may be incomplete or estimated. Confirm important traits with the shelter or foster; scores are not adoption odds.
          </p>

          {fitScoreScope.count > 0 ? (
            <p className="mt-1 max-w-2xl text-[10px] leading-4 text-[#526B78]">
              Scores compare {fitScoreScope.count} answered matching {fitScoreScope.count === 1 ? "preference" : "preferences"}.
            </p>
          ) : null}
        </section>

        {filtersOpen ? (
          <section
            id="result-filters"
            ref={filtersRef}
            className="mt-2 max-w-full min-w-0 scroll-mt-20 overflow-hidden rounded-[1.5rem] border border-[#183D35]/10 bg-white p-4 shadow-lg shadow-[#183D35]/5 sm:p-5"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="font-['Fraunces',serif] text-xl font-semibold text-[#183D35]">
                  Fine-tune matches
                </h2>
                <p className="mt-1 text-sm font-semibold leading-6 text-[#6f6a66]">
                  Narrow the list without changing quiz scores.
                </p>
              </div>

              <button
                type="button"
                onClick={resetFilters}
                className="inline-flex min-h-11 shrink-0 items-center text-xs font-bold uppercase tracking-[0.16em] text-[#6F6A66] underline underline-offset-4 hover:text-[#183D35]"
              >
                Reset
              </button>
            </div>

            <div className="mt-4 grid min-w-0 grid-cols-2 gap-3 md:grid-cols-5">
              <label className="col-span-2 min-w-0 text-xs font-bold uppercase tracking-[0.14em] text-[#6F6A66] md:col-span-1">
                Shelter or rescue
                <select
                  value={rescueFilter}
                  onChange={(e) => setFilter("rescueFilter", e.target.value)}
                  className="mt-2 w-full min-w-0 max-w-full rounded-xl border border-[#183D35]/15 bg-[#f5f1e9] px-3 py-3 text-sm font-semibold normal-case tracking-normal text-[#183D35]"
                >
                  <option value="all">All sources</option>
                  {rescueOptions.map((rescue) => (
                    <option key={rescue.id} value={rescue.id}>
                      {rescue.name} ({rescue.count})
                    </option>
                  ))}
                </select>
              </label>

              <label className="min-w-0 text-xs font-bold uppercase tracking-[0.14em] text-[#6F6A66]">
                State
                <select
                  value={stateFilter}
                  onChange={(e) => setFilter("stateFilter", e.target.value)}
                  className="mt-2 w-full min-w-0 max-w-full rounded-xl border border-[#183D35]/15 bg-[#f5f1e9] px-3 py-3 text-sm font-semibold normal-case tracking-normal text-[#183D35]"
                >
                  <option value="all">All states</option>
                  {stateOptions.map(([state, count]) => (
                    <option key={state} value={state}>
                      {state} ({count})
                    </option>
                  ))}
                </select>
              </label>

              <label className="min-w-0 text-xs font-bold uppercase tracking-[0.14em] text-[#6F6A66]">
                Age
                <select
                  value={ageFilter}
                  onChange={(e) => setFilter("ageFilter", e.target.value)}
                  className="mt-2 w-full min-w-0 max-w-full rounded-xl border border-[#183D35]/15 bg-[#f5f1e9] px-3 py-3 text-sm font-semibold normal-case tracking-normal text-[#183D35]"
                >
                  {AGE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="min-w-0 text-xs font-bold uppercase tracking-[0.14em] text-[#6F6A66]">
                Size
                <select
                  value={sizeFilter}
                  onChange={(e) => setFilter("sizeFilter", e.target.value)}
                  className="mt-2 w-full min-w-0 max-w-full rounded-xl border border-[#183D35]/15 bg-[#f5f1e9] px-3 py-3 text-sm font-semibold normal-case tracking-normal text-[#183D35]"
                >
                  {SIZE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="min-w-0 text-xs font-bold uppercase tracking-[0.14em] text-[#6F6A66]">
                Energy
                <select
                  value={energyFilter}
                  onChange={(e) => setFilter("energyFilter", e.target.value)}
                  className="mt-2 w-full min-w-0 max-w-full rounded-xl border border-[#183D35]/15 bg-[#f5f1e9] px-3 py-3 text-sm font-semibold normal-case tracking-normal text-[#183D35]"
                >
                  {ENERGY_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="mt-4 flex max-w-full flex-wrap gap-2 pb-1">
              {[
                ["Hypoallergenic", "hypoOnly", hypoOnly],
                ["Potty trained", "pottyOnly", pottyOnly],
                ["Kids", "kidsOnly", kidsOnly],
                ["Cats", "catsOnly", catsOnly],
                ["Dogs", "dogsOnly", dogsOnly],
              ].map(([label, filterName, checked]) => (
                <label
                  key={label}
                  className={[
                    "inline-flex min-h-11 shrink-0 cursor-pointer items-center rounded-full border px-3 py-2 text-xs font-bold uppercase tracking-[0.14em]",
                    checked
                      ? "border-[#183D35] bg-[#183D35] text-[#F3C982]"
                      : "border-[#183D35]/15 bg-[#f5f1e9] text-[#6F6A66]",
                  ].join(" ")}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => setFilter(filterName, e.target.checked)}
                    className="sr-only"
                  />
                  {label}
                </label>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setFiltersOpen(false)}
              className="mt-4 w-full rounded-full bg-[#183D35] px-5 py-3 text-xs font-black uppercase tracking-[0.16em] text-[#F3C982] hover:bg-[#12332C]"
            >
              Show {filteredRows.length} matches
            </button>
          </section>
        ) : null}

        {loading ? (
          <DogGridSkeleton count={6} label="Loading matches." variant="match" />
        ) : err ? (
          <div className="hf-results-state mt-5 rounded-[1.6rem] border border-red-200 bg-red-50 p-5">
            <h2 className="font-['Fraunces',serif] text-2xl font-semibold text-[#183D35]">
              We couldn't load your matches.
            </h2>

            <p className="mt-2 text-sm leading-6 text-red-700">
              {err}
            </p>

            <Link
              to="/quiz"
              className="mt-5 inline-flex min-h-11 items-center justify-center rounded-full bg-[#183D35] px-5 py-3 text-xs font-bold uppercase tracking-[0.16em] text-[#F3C982] hover:bg-[#12332C]"
            >
              Take or restart the quiz
            </Link>
          </div>
        ) : filteredRows.length === 0 ? (
          <div className="hf-results-state mt-5 rounded-[1.6rem] border border-[#183D35]/10 bg-white/62 p-5">
            <h2 className="font-['Fraunces',serif] text-2xl font-semibold text-[#183D35]">
              {activeFilterCount > 0 ? "No dogs match your current filters." : "No dogs are available to match right now."}
            </h2>

            <p className="mt-2 text-sm leading-6 text-[#6F6A66]">
              {activeFilterCount > 0
                ? "Try clearing filters or refining your quiz answers."
                : "You can browse adoptable dogs or refine your answers and check again later."}
            </p>

            <div className="mt-5 flex flex-wrap gap-2">
              {activeFilterCount > 0 ? (
                <button
                  type="button"
                  onClick={resetFilters}
                  className="min-h-11 rounded-full bg-[#183D35] px-5 py-3 text-xs font-bold uppercase tracking-[0.16em] text-[#F3C982] hover:bg-[#12332C]"
                >
                  Clear filters
                </button>
              ) : (
                <Link to="/dogs" className="inline-flex min-h-11 items-center justify-center rounded-full bg-[#183D35] px-5 py-3 text-xs font-bold uppercase tracking-[0.16em] text-[#F3C982] hover:bg-[#12332C]">Browse dogs</Link>
              )}
            </div>
          </div>
        ) : (
          <section className="mt-2" data-site-reveal>
            {activeFilterCount > 0 ? (
              <div className="mb-2 flex justify-end">
                <button
                  type="button"
                  onClick={resetFilters}
                  className="min-h-9 px-2 text-[11px] font-bold text-[#176A8D] underline underline-offset-4 hover:text-[#123D56]"
                >
                  Clear filters
                </button>
              </div>
            ) : null}

            <div className="hf-match-results-grid grid grid-cols-1 items-start gap-4 md:grid-cols-2 md:gap-5 xl:grid-cols-3 xl:gap-6" data-testid="match-results-grid">
              {visibleRows.map((row, idx) => (
                <DogCard
                  key={row.dog?.id ?? idx}
                  dog={row.dog}
                  showMatch
                  scorePct={row.scorePct}
                  breakdown={row.breakdown}
                  sessionId={sessionId}
                  variant="match"
                  rank={idx + 1}
                />
              ))}
            </div>

            <div className="mt-6 flex flex-col items-center gap-3">
              <p className="text-sm font-semibold text-[#6F6A66]" aria-live="polite">
                Showing {visibleRows.length} of {filteredRows.length} matches
              </p>
              {visibleRows.length < filteredRows.length ? (
                <button
                  type="button"
                  onClick={() => setVisibleMatchCount((current) =>
                    getNextVisibleDogCount(current, filteredRows.length)
                  )}
                  className="min-h-11 rounded-full bg-[#183D35] px-6 py-3 text-xs font-bold uppercase tracking-[0.16em] text-[#F3C982] shadow-sm hover:bg-[#12332C] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#183D35]"
                >
                  Load more matches
                </button>
              ) : null}
            </div>
          </section>
        )}
      </main>

      <SiteFooter />
    </div>
  );
}

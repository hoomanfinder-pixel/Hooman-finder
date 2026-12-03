// src/pages/Dogs.jsx
import React, { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import DogCard from "../components/DogCard";
import DogGridSkeleton from "../components/DogGridSkeleton";
import SEO from "../components/SEO";
import SiteFooter from "../components/SiteFooter";
import SiteNavMenu from "../components/SiteNavMenu";
import Breadcrumbs, { StructuredData } from "../components/Breadcrumbs";
import { breadcrumbJsonLd } from "../lib/structuredData";
import { filterPublicDogs } from "../lib/dogVisibility";
import { filterDogItems } from "../lib/dogListFilters";
import {
  getNextVisibleDogCount,
  getVisibleDogItems,
  INITIAL_DOG_CARD_COUNT,
} from "../lib/incrementalDogRendering";
import {
  getDogApplyLink,
  getDogSourceFilterId,
  getDogSourceName,
  hasDogLevelSource,
} from "../lib/dogSource";
import { supabase } from "../lib/supabase";
import { INDEXABLE_ROUTE_SEO, readPrerenderData } from "../lib/siteSeo";
import { fetchAllPublicDogs } from "../lib/publicDogsQuery";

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
  { label: "X-Large", value: "X-Large" },
];

const ENERGY_OPTIONS = [
  { label: "All energy", value: "all" },
  { label: "Low", value: "Low" },
  { label: "Moderate", value: "Moderate" },
  { label: "High", value: "High" },
];

function urgencyRank(level) {
  switch (level) {
    case "Critical":
      return 1;
    case "High":
    case "Urgent":
      return 2;
    case "Standard":
      return 3;
    case "Adopted":
      return 4;
    default:
      return 5;
  }
}

function normalizeDog(dog) {
  const joinedShelter = dog?.shelters || null;
  const dogLevelSource = hasDogLevelSource(dog);

  const fallbackShelter =
    dogLevelSource
      ? {
          id: getDogSourceFilterId(dog) || null,
          name: getDogSourceName(dog),
          website: dog.shelter_website || dog.source_url || null,
          apply_url: getDogApplyLink(dog) || null,
          logo_url: null,
          city: dog.placement_city || null,
          state: dog.placement_state || null,
        }
      : null;

  return {
    ...dog,
    age_years: dog.age_years,
    display_age: dog.age_text || (dog.age_years ? `${dog.age_years} years` : null),
    photo_url: dog.photo_url,
    shelters: fallbackShelter || joinedShelter,
  };
}

function getShelterId(dog) {
  return getDogSourceFilterId(dog) || "";
}

function getShelterName(dog) {
  return getDogSourceName(dog);
}

export default function Dogs() {
  const initialDogs = useMemo(
    () => filterPublicDogs(readPrerenderData("dogs") || []).map(normalizeDog),
    []
  );
  const [loading, setLoading] = useState(initialDogs.length === 0);
  const [loadError, setLoadError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [dogs, setDogs] = useState(initialDogs);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [visibleDogCount, setVisibleDogCount] = useState(INITIAL_DOG_CARD_COUNT);
  const filtersRef = useRef(null);

  const [rescueFilter, setRescueFilter] = useState("all");
  const [stateFilter, setStateFilter] = useState("all");
  const [ageFilter, setAgeFilter] = useState("all");
  const [sizeFilter, setSizeFilter] = useState("all");
  const [energyFilter, setEnergyFilter] = useState("all");

  const [hypoOnly, setHypoOnly] = useState(false);
  const [pottyOnly, setPottyOnly] = useState(false);
  const [kidsOnly, setKidsOnly] = useState(false);
  const [catsOnly, setCatsOnly] = useState(false);
  const [dogsOnly, setDogsOnly] = useState(false);

  useEffect(() => {
    let mounted = true;

    async function loadDogs() {
      setLoading(true);
      setLoadError("");

      try {
        const data = await fetchAllPublicDogs(supabase, {
          select: `
          *,
          shelters (
            id,
            name,
            city,
            state,
            website,
            apply_url,
            logo_url
          ),
          ingestion_sources (
            id,
            source_type,
            external_org_id,
            enabled,
            publication_eligible,
            last_successful_sync_at
          )
          `,
        });

        if (!mounted) return;

        setDogs(data.map(normalizeDog));
      } catch (error) {
        if (!mounted) return;
        console.error("Error fetching dogs:", error);
        setLoadError(
          "We couldn't fully load the latest adoptable-dog listings. Please try again."
        );
      } finally {
        if (mounted) setLoading(false);
      }
    }

    loadDogs();

    return () => {
      mounted = false;
    };
  }, [loadAttempt]);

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
      const state = String(dog.placement_state || "").trim().toUpperCase();
      if (state) counts.set(state, (counts.get(state) || 0) + 1);
    });
    return [...counts.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [dogs]);

  const filteredDogs = useMemo(() => {
    return filterDogItems(dogs, {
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
    })
      .sort((a, b) => {
        const urgencyDiff = urgencyRank(a.urgency_level) - urgencyRank(b.urgency_level);
        if (urgencyDiff !== 0) return urgencyDiff;
        return new Date(b.created_at || 0) - new Date(a.created_at || 0);
      });
  }, [
    dogs,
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
    setVisibleDogCount(INITIAL_DOG_CARD_COUNT);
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

  const visibleDogs = useMemo(
    () => getVisibleDogItems(filteredDogs, visibleDogCount),
    [filteredDogs, visibleDogCount]
  );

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

  function resetFilters() {
    setRescueFilter("all");
    setStateFilter("all");
    setAgeFilter("all");
    setSizeFilter("all");
    setEnergyFilter("all");
    setHypoOnly(false);
    setPottyOnly(false);
    setKidsOnly(false);
    setCatsOnly(false);
    setDogsOnly(false);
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

  function retryLoadDogs() {
    if (loading) return;
    setLoadAttempt((current) => current + 1);
  }

  return (
    <div className="min-h-screen overflow-x-hidden bg-[#F5F1E9] font-['Inter',sans-serif] text-[#183D35]">
      <SEO
        title={INDEXABLE_ROUTE_SEO["/dogs"].title}
        description={INDEXABLE_ROUTE_SEO["/dogs"].description}
        canonicalPath="/dogs"
        ogImage="/home-hero-dogs.jpg"
        ogImageAlt="Adoptable dogs available through Hooman Finder"
      />
      <StructuredData
        value={{
          "@context": "https://schema.org",
          "@graph": [
            breadcrumbJsonLd([
              { label: "Home", to: "/" },
              { label: "Dogs", to: "/dogs" },
            ]),
            {
              "@type": "CollectionPage",
              name: "Adoptable rescue dogs",
              url: "https://hoomanfinder.com/dogs",
              description: INDEXABLE_ROUTE_SEO["/dogs"].description,
            },
          ],
        }}
      />

      <header className="sticky top-0 z-50 border-b border-[#C7D4BB]/60 bg-[#F5F1E9]/95 backdrop-blur">
        <div className="mx-auto grid max-w-6xl grid-cols-[auto_1fr_auto] items-center gap-2 px-4 py-2.5 sm:px-6 lg:px-8">
          <Link
            to="/"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-[#C7D4BB] bg-white p-1.5"
            aria-label="Go home"
          >
            <img
              src="/logo-180.png"
              alt="Hooman Finder"
              className="h-full w-full object-contain"
              onError={(e) => {
                e.currentTarget.style.visibility = "hidden";
              }}
            />
          </Link>

          <button
            type="button"
            onClick={toggleFilters}
            aria-expanded={filtersOpen}
            aria-controls="browse-filters"
            className="mx-auto inline-flex min-h-11 w-full max-w-[11rem] items-center justify-center rounded-full bg-[#183D35] px-4 text-[11px] font-bold uppercase tracking-[0.16em] text-[#F3C982] shadow-sm transition hover:bg-[#12332C]"
          >
            Filter
            {activeFilterCount > 0 ? (
              <span className="ml-2 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[#F3C982] px-1.5 text-[10px] font-bold text-[#12332C]">
                {activeFilterCount}
              </span>
            ) : null}
          </button>

          <div className="flex items-center justify-end gap-2">
            <SiteNavMenu />
            <Link
              to="/saved"
              className="hidden rounded-full border border-[#C7D4BB] bg-white px-3.5 py-2 text-[11px] font-bold text-[#183D35] hover:bg-[#EFE8DC] sm:inline-flex"
            >
              Saved
            </Link>

            <Link
              to="/quiz"
              className="inline-flex min-h-9 items-center justify-center rounded-full bg-[#183D35] px-3.5 text-[11px] font-bold uppercase tracking-[0.16em] text-[#F3C982] shadow-sm transition hover:bg-[#12332C]"
            >
              Quiz
            </Link>
          </div>
        </div>

      </header>

      <main className="mx-auto w-full max-w-6xl px-4 py-4 sm:px-6 sm:py-6 lg:px-8">
        <Breadcrumbs
          items={[
            { label: "Home", to: "/" },
            { label: "Dogs", to: "/dogs" },
          ]}
        />
        <section className="pb-1.5" data-site-reveal>
          <p className="text-[10.5px] font-bold uppercase tracking-[0.24em] text-[#6F6A66]">
            Available dogs
          </p>

          <h1 className="mt-1.5 max-w-2xl font-['Fraunces',serif] text-[1.75rem] font-semibold leading-[1.05] text-[#183D35] sm:text-4xl">
            Browse current adoptable rescue dogs.
          </h1>

          <p className="mt-1.5 max-w-2xl text-[13px] leading-5 text-[#6F6A66] sm:text-base sm:leading-6">
            These current dogs are listed through shelters and rescues represented on
            Hooman Finder. Open a profile for confirmed details and the official adoption link,
            or take the quiz for guided matches.
          </p>
        </section>

        {filtersOpen ? (
          <section
            id="browse-filters"
            ref={filtersRef}
            role="region"
            aria-labelledby="browse-filter-title"
            className="max-w-full min-w-0 scroll-mt-20 overflow-hidden rounded-[1.5rem] border border-[#C7D4BB] bg-white p-4 shadow-lg shadow-[#183D35]/5 sm:p-5"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="browse-filter-title" className="font-['Fraunces',serif] text-xl font-semibold text-[#183D35]">
                  Narrow your search
                </h2>
                <p className="mt-1 text-sm leading-6 text-[#6F6A66]">
                  Filter by the details that matter for your home.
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
                  onChange={(e) => setRescueFilter(e.target.value)}
                  className="mt-2 w-full min-w-0 max-w-full rounded-xl border border-[#C7D4BB] bg-[#F5F1E9] px-3 py-3 text-sm font-semibold normal-case tracking-normal text-[#183D35]"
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
                  onChange={(e) => setStateFilter(e.target.value)}
                  className="mt-2 w-full min-w-0 max-w-full rounded-xl border border-[#C7D4BB] bg-[#F5F1E9] px-3 py-3 text-sm font-semibold normal-case tracking-normal text-[#183D35]"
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
                  onChange={(e) => setAgeFilter(e.target.value)}
                  className="mt-2 w-full min-w-0 max-w-full rounded-xl border border-[#C7D4BB] bg-[#F5F1E9] px-3 py-3 text-sm font-semibold normal-case tracking-normal text-[#183D35]"
                >
                  {AGE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="min-w-0 text-xs font-bold uppercase tracking-[0.14em] text-[#6F6A66]">
                Size
                <select
                  value={sizeFilter}
                  onChange={(e) => setSizeFilter(e.target.value)}
                  className="mt-2 w-full min-w-0 max-w-full rounded-xl border border-[#C7D4BB] bg-[#F5F1E9] px-3 py-3 text-sm font-semibold normal-case tracking-normal text-[#183D35]"
                >
                  {SIZE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="min-w-0 text-xs font-bold uppercase tracking-[0.14em] text-[#6F6A66]">
                Energy
                <select
                  value={energyFilter}
                  onChange={(e) => setEnergyFilter(e.target.value)}
                  className="mt-2 w-full min-w-0 max-w-full rounded-xl border border-[#C7D4BB] bg-[#F5F1E9] px-3 py-3 text-sm font-semibold normal-case tracking-normal text-[#183D35]"
                >
                  {ENERGY_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="mt-4 flex max-w-full flex-wrap gap-2 pb-1">
              {[
                ["Hypoallergenic", hypoOnly, setHypoOnly],
                ["Potty trained", pottyOnly, setPottyOnly],
                ["Kids", kidsOnly, setKidsOnly],
                ["Cats", catsOnly, setCatsOnly],
                ["Dogs", dogsOnly, setDogsOnly],
              ].map(([label, checked, setter]) => (
                <label
                  key={label}
                  className={[
                    "inline-flex min-h-11 cursor-pointer items-center rounded-full border px-3 py-2 text-xs font-bold uppercase tracking-[0.14em]",
                    checked
                      ? "border-[#183D35] bg-[#183D35] text-[#F3C982]"
                      : "border-[#C7D4BB] bg-[#F5F1E9] text-[#6F6A66]",
                  ].join(" ")}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => setter(e.target.checked)}
                    className="sr-only"
                  />
                  {label}
                </label>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setFiltersOpen(false)}
              className="mt-4 mb-2 min-h-11 w-full rounded-full bg-[#183D35] px-5 py-3 text-xs font-bold uppercase tracking-[0.16em] text-[#F3C982] hover:bg-[#12332C]"
              style={{ marginBottom: "max(0.5rem, env(safe-area-inset-bottom))" }}
            >
              Show {filteredDogs.length} dogs
            </button>
          </section>
        ) : null}

        {loadError ? (
          <section
            role="alert"
            aria-labelledby="dog-list-load-error-title"
            className="mt-5 rounded-[1.35rem] border border-amber-300 bg-amber-50 p-5 text-[#183D35]"
          >
            <h2
              id="dog-list-load-error-title"
              className="font-['Fraunces',serif] text-xl font-semibold"
            >
              We couldn't fully load the latest listings.
            </h2>
            <p className="mt-2 text-sm leading-6 text-[#6F6A66]">
              {dogs.length > 0
                ? "We're showing the valid listings that were already available, but some current dogs may be missing."
                : loadError}
            </p>
            <button
              type="button"
              onClick={retryLoadDogs}
              disabled={loading}
              className="mt-4 min-h-11 rounded-full bg-[#183D35] px-5 py-3 text-xs font-bold uppercase tracking-[0.16em] text-[#F3C982] shadow-sm hover:bg-[#12332C] disabled:cursor-wait disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#183D35]"
            >
              Retry loading listings
            </button>
          </section>
        ) : null}

        {loading && dogs.length > 0 ? (
          <p role="status" className="mt-4 text-sm font-semibold text-[#6F6A66]">
            Refreshing adoptable dogs…
          </p>
        ) : null}

        {loading && dogs.length === 0 ? (
          <DogGridSkeleton count={6} />
        ) : filteredDogs.length === 0 && !loadError ? (
          <div className="mt-5 rounded-[1.35rem] border border-[#C7D4BB] bg-white/60 p-5">
              <h2 className="font-['Fraunces',serif] text-2xl font-semibold text-[#183D35]">
                {activeFilterCount > 0
                  ? "No dogs match those filters yet."
                  : "No adoptable dogs are available right now."}
            </h2>

            <p className="mt-2 text-sm leading-6 text-[#6F6A66]">
              {activeFilterCount > 0
                ? "Try clearing a few filters or taking the matching quiz."
                : "The public catalog is empty at the moment. Check back as shelters update their listings."}
            </p>

            <div className="mt-5 flex flex-col gap-3 sm:flex-row">
              {activeFilterCount > 0 ? (
                <button
                  type="button"
                  onClick={resetFilters}
                  className="inline-flex min-h-11 items-center justify-center rounded-full bg-[#183D35] px-5 py-3 text-xs font-bold uppercase tracking-[0.16em] text-[#F3C982]"
                >
                  Clear filters
                </button>
              ) : (
                <Link to="/" className="inline-flex min-h-11 items-center justify-center rounded-full bg-[#183D35] px-5 py-3 text-xs font-bold uppercase tracking-[0.16em] text-[#F3C982]">
                  Go to Hooman Finder home
                </Link>
              )}
              <Link to="/quiz" className="inline-flex min-h-11 items-center justify-center rounded-full border border-[#183D35]/20 px-5 py-3 text-center text-xs font-bold uppercase tracking-[0.16em] text-[#183D35]">
                Take quiz
              </Link>
            </div>
          </div>
        ) : filteredDogs.length > 0 ? (
          <section className="mt-4 sm:mt-6" data-site-reveal>
            <div className="mb-3 flex items-center justify-between gap-3">
              <p className="text-sm font-semibold text-[#6F6A66]">
                <span className="font-bold text-[#183D35]">{filteredDogs.length}</span> available dogs
              </p>

              {activeFilterCount > 0 ? (
                <button
                  type="button"
                  onClick={resetFilters}
                  className="inline-flex min-h-11 items-center text-[11px] font-bold uppercase tracking-[0.16em] text-[#6F6A66] underline underline-offset-4 hover:text-[#183D35]"
                >
                  Clear
                </button>
              ) : null}
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3">
              {visibleDogs.map((dog) => (
                <DogCard
                  key={dog.id}
                  dog={dog}
                  scorePct={null}
                  showMatch={false}
                  variant="grid"
                />
              ))}
            </div>

            <div className="mt-6 flex flex-col items-center gap-3">
              <p className="text-sm font-semibold text-[#6F6A66]" aria-live="polite">
                Showing {visibleDogs.length} of {filteredDogs.length} dogs
              </p>
              {visibleDogs.length < filteredDogs.length ? (
                <button
                  type="button"
                  onClick={() => setVisibleDogCount((current) =>
                    getNextVisibleDogCount(current, filteredDogs.length)
                  )}
                  className="min-h-11 rounded-full bg-[#183D35] px-6 py-3 text-xs font-bold uppercase tracking-[0.16em] text-[#F3C982] shadow-sm hover:bg-[#12332C] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#183D35]"
                >
                  Load more dogs
                </button>
              ) : null}
            </div>
          </section>
        ) : null}
      </main>

      <SiteFooter />
    </div>
  );
}

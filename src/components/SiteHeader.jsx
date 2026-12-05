// src/components/SiteHeader.jsx
import React from "react";
import { Link } from "react-router-dom";
import SiteNavMenu from "./SiteNavMenu";
import { ArrowLeftIcon } from "./Icons";

const CTA_VARIANTS = {
  primary: "bg-[#176A8D] text-white hover:bg-[#123D56]",
  secondary: "border border-[#176A8D]/20 bg-white text-[#123D56] hover:bg-[#E8F6FB]",
};

// Shared chrome for pages with a simple "logo + CTAs" or "back link + CTAs"
// header (About/Contact/Privacy/Terms/JoinShelters/Shelter/DogDetail). Pages
// with embedded state in their header (progress bar, filter badge, etc.)
// keep their own bespoke header and just match this palette in place.
export default function SiteHeader({ back = null, ctas = [] }) {
  return (
    <header className="hf-blue-site-header sticky top-0 z-40 border-b border-[#C7D4BB]/60 bg-[#F5F1E9]/95 backdrop-blur">
      <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3 sm:px-6 lg:px-8">
        {back ? (
          <Link
            to={back.to}
            className="inline-flex min-h-11 shrink-0 items-center gap-2 text-sm font-semibold text-[#123D56] hover:underline"
          >
            <ArrowLeftIcon /> {back.label}
          </Link>
        ) : (
          <Link
            to="/"
            aria-label="Go to Hooman Finder homepage"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-[#176A8D]/20 bg-white p-1.5"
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
        )}

        {ctas.length ? (
          <div className="flex items-center gap-2">
            <SiteNavMenu />
            {ctas.map((cta) => (
              <Link
                key={cta.label}
                to={cta.to}
                className={[
                  "inline-flex min-h-11 items-center justify-center whitespace-nowrap rounded-full px-2.5 text-[11px] font-bold transition sm:px-4 sm:text-[13px]",
                  cta.variant === "secondary" ? "max-[359px]:hidden" : "",
                  CTA_VARIANTS[cta.variant] || CTA_VARIANTS.secondary,
                ].join(" ")}
              >
                {cta.label}
              </Link>
            ))}
          </div>
        ) : <SiteNavMenu />}
      </div>
    </header>
  );
}

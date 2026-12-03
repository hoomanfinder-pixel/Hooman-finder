// src/pages/About.jsx
import React from "react";
import { useNavigate } from "react-router-dom";
import SEO from "../components/SEO";
import SiteHeader from "../components/SiteHeader";
import SiteFooter from "../components/SiteFooter";

export default function About() {
  const navigate = useNavigate();

  return (
    <div className="min-h-screen bg-[#F5F1E9] font-['Inter',sans-serif] text-[#183D35] flex flex-col">
      <SEO
        title="About Hooman Finder | Dog Adoption Matching"
        description="Learn how Hooman Finder helps adopters discover rescue dogs that may fit their lifestyle, home, and adoption preferences."
        canonicalPath="/about"
        ogImage="/hero-dog.jpg"
        ogImageAlt="Adoptable rescue dog"
      />
      <SiteHeader
        ctas={[
          { label: "Browse dogs", to: "/dogs", variant: "secondary" },
          { label: "Take the quiz", to: "/quiz", variant: "primary" },
        ]}
      />

      <main className="mx-auto max-w-6xl w-full px-4 py-7 sm:py-10 flex-1">
        <section className="grid items-center gap-7 border-b border-[#183D35]/12 pb-8 md:grid-cols-[1.1fr_0.9fr] md:gap-12 md:pb-12">
          <div className="max-w-3xl">
              <p className="mb-3 text-[10px] font-black uppercase tracking-[0.24em] text-[#946B42]">A more thoughtful way to discover</p>
              <h1 className="font-['Fraunces',serif] text-4xl md:text-5xl font-semibold leading-[1.04] tracking-[-0.025em] text-[#183D35]">
                About Hooman Finder
              </h1>

              <p className="mt-4 max-w-2xl text-[#6F6A66] leading-relaxed">
                Hooman Finder helps people discover rescue dogs whose available profiles
                align with their lifestyle, home, and routine.
              </p>

              <div className="mt-6 flex flex-col sm:flex-row gap-3">
                <button
                  onClick={() => navigate("/quiz")}
                  className="inline-flex min-h-11 items-center justify-center rounded-full bg-[#183D35] px-7 py-3 text-sm font-semibold text-[#F3C982] hover:bg-[#12332C]"
                >
                  Start matching
                </button>

                <button
                  onClick={() => navigate("/dogs")}
                  className="inline-flex min-h-11 items-center justify-center rounded-full bg-white/65 px-7 py-3 text-sm font-semibold text-[#183D35] border border-[#C7D4BB] hover:bg-[#EFE8DC]"
                >
                  Browse adoptable dogs
                </button>

                <button
                  onClick={() => navigate("/contact")}
                  className="inline-flex min-h-11 items-center justify-center rounded-full bg-white/65 px-7 py-3 text-sm font-semibold text-[#183D35] border border-[#C7D4BB] hover:bg-[#EFE8DC]"
                >
                  Contact
                </button>
              </div>

              <p className="mt-4 text-xs leading-5 text-[#6F6A66]">
                Note: Hooman Finder does not process adoptions. Applications and
                final decisions happen directly through the shelter/rescue.
              </p>
          </div>
          <img src="/hero-dog.jpg" alt="A rescue dog relaxing at home" className="aspect-[4/3] w-full rounded-[1.5rem] object-cover md:aspect-[5/4]" />
        </section>

        {/* Content blocks */}
        <section className="mt-7 grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3 lg:gap-7">
          <div className="border-t border-[#183D35]/15 pt-4">
            <h2 className="font-['Fraunces',serif] text-lg font-semibold text-[#183D35]">Why this matters</h2>
            <p className="mt-3 text-[#6F6A66] leading-relaxed">
              Adoption works best when the fit is realistic. Mismatches and returns
              are hard on adopters, shelters, and dogs, so Hooman Finder starts with
              lifestyle fit before the application step.
            </p>
          </div>

          <div className="border-t border-[#183D35]/15 pt-4">
            <h2 className="font-['Fraunces',serif] text-lg font-semibold text-[#183D35]">Our mission</h2>
            <p className="mt-3 text-[#6F6A66] leading-relaxed">
              Help more people find adoptable dogs with confidence by making rescue
              dog matching simpler, clearer, and more personal.
            </p>
          </div>

          <div className="border-t border-[#183D35]/15 pt-4">
            <h2 className="font-['Fraunces',serif] text-lg font-semibold text-[#183D35]">Why I started it</h2>
            <p className="mt-3 text-[#6F6A66] leading-relaxed">
              I've always wanted to rescue. I also wanted a faster, more specific
              way to find the "right" dog who's already out there waiting. Hooman
              Finder is my attempt to make dog adoption feel more thoughtful, so
              more rescue dogs land in better-fit homes.
            </p>

            <div className="mt-4 border-l-2 border-[#946B42] bg-white/45 px-3 py-2 text-sm text-[#6F6A66]">
              <span className="font-semibold text-[#183D35]">Founder:</span>{" "}
              Lauren Breukink
            </div>
          </div>
        </section>

        {/* Bottom CTA strip */}
        <section className="mt-8 flex flex-col items-start justify-between gap-4 border-t border-[#183D35]/12 pt-6 md:flex-row md:items-center">
          <div>
            <h3 className="font-['Fraunces',serif] text-lg font-semibold text-[#183D35]">
              Ready to meet your match?
            </h3>
            <p className="mt-1 text-sm text-[#6F6A66]">
              Take the dog adoption quiz and get a ranked list. Then apply directly through the shelter.
            </p>
          </div>

          <div className="flex flex-wrap gap-3">
            <button
              onClick={() => navigate("/quiz")}
              className="inline-flex min-h-11 items-center justify-center rounded-full bg-[#183D35] px-6 py-2.5 text-sm font-semibold text-[#F3C982] hover:bg-[#12332C]"
            >
              Take the quiz
            </button>

            <button
              onClick={() => navigate("/")}
              className="inline-flex min-h-11 items-center justify-center rounded-full bg-white/65 px-6 py-2.5 text-sm font-semibold text-[#183D35] border border-[#C7D4BB] hover:bg-[#EFE8DC]"
            >
              Back to home
            </button>
          </div>
        </section>
      </main>

      <SiteFooter />
    </div>
  );
}

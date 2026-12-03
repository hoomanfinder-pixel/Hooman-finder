import React from "react";
import SEO from "../components/SEO";
import SiteHeader from "../components/SiteHeader";
import SiteFooter from "../components/SiteFooter";

export default function Privacy() {
  return (
    <div className="min-h-screen bg-[#F5F1E9] font-['Inter',sans-serif] text-[#183D35] flex flex-col">
      <SEO
        title="Privacy Policy | Hooman Finder"
        description="Read how Hooman Finder handles quiz answers, saved dogs, and contact information."
        canonicalPath="/privacy"
        ogImage="/home-hero-dogs.jpg"
        ogImageAlt="Rescue dogs looking for their future home"
      />
      <SiteHeader ctas={[{ label: "Browse dogs", to: "/dogs", variant: "secondary" }]} />

      <main className="mx-auto max-w-3xl w-full px-4 py-10 flex-1">
        <h1 className="font-['Fraunces',serif] text-3xl font-semibold tracking-tight text-[#183D35]">
          Privacy Policy
        </h1>
        <p className="mt-2 text-sm text-[#6F6A66]">Last updated: August 9, 2026</p>

        <div className="mt-6 divide-y divide-[#183D35]/12 border-y border-[#183D35]/12 text-[#6F6A66]">
          <section>
            <h2 className="pt-5 font-['Fraunces',serif] text-xl font-semibold text-[#183D35]">What Hooman Finder Does</h2>
            <p className="mt-2">
              Hooman Finder helps users browse adoptable dogs and use a quiz to suggest
              potential lifestyle matches. Adoption availability and dog details come from
              rescues, shelters, or their public listings and may change.
            </p>
          </section>

          <section className="py-5">
            <h2 className="font-['Fraunces',serif] text-lg font-semibold text-[#183D35]">Analytics</h2>
            <p className="mt-2">
              We use Google Analytics to understand visits and how people navigate the site.
              Google Analytics may receive information such as pages viewed, referral source,
              general browser and device details, approximate location, and identifiers stored
              in cookies or similar technologies. We do not send your quiz answers or saved dogs
              to Google Analytics.
            </p>
          </section>

          <section className="py-5">
            <h2 className="font-['Fraunces',serif] text-lg font-semibold text-[#183D35]">Information We Use</h2>
            <p className="mt-2">
              Quiz answers and saved dogs are stored locally in your browser so you can revisit
              your matches on the same device. If you email us, we receive the information you
              choose to send.
            </p>
          </section>

          <section className="py-5">
            <h2 className="font-['Fraunces',serif] text-lg font-semibold text-[#183D35]">Adoption Details</h2>
            <p className="mt-2">
              Hooman Finder does not process adoptions, make rescue decisions, or guarantee
              availability. Please confirm adoption details directly with the rescue or shelter.
            </p>
          </section>

          <section className="py-5">
            <h2 className="font-['Fraunces',serif] text-lg font-semibold text-[#183D35]">Contact</h2>
            <p className="mt-2">
              Questions about this policy can be sent to{" "}
              <a className="font-semibold underline" href="mailto:info@hoomanfinder.com">
                info@hoomanfinder.com
              </a>
              .
            </p>
          </section>
        </div>
      </main>

      <SiteFooter />
    </div>
  );
}

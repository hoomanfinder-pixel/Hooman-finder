# Two county dog feeds · December 24, 2026

**data provided by permission of King County**

**Investigate King County first.** Of 57 unique county-scoped dog IDs, only 10 had an individual HTTPS link matching the county and animal ID. None has a verified live adoption destination, established placement, withdrawal history and cleared image rights. Count zero as new inventory. No emails, applications, partner requests, provider logins or production imports were made.

[Machine-readable evidence and advisory](HF-006-MD-WA.json) includes the queries, source metadata, timestamps, response digests and model-generated test plan. The collector discarded animal records after aggregation. Independent observations at 17:42 and 17:45 UTC matched on counts, update times and row-response hashes. This short interval tests consistency within one refresh. It does not establish sustained reliability.

| County | Official source | Feed refresh UTC | Snapshot at 17:45 UTC |
|---|---|---|---|
| Montgomery, MD | [Adoptable Pets](https://data.montgomerycountymd.gov/Public-Safety/Adoptable-Pets/e54u-qx42) · [schema](https://data.montgomerycountymd.gov/api/views/e54u-qx42.json) | 17:00:31 | 40 dog IDs, 40 HTTP image links, zero profile links |
| King, WA | [Lost, found, adoptable pets](https://data.kingcounty.gov/Pets/Lost-found-adoptable-pets/yaai-7frk) · [schema](https://data.kingcounty.gov/api/views/yaai-7frk.json) | 17:33:12 | 17 adoptable dog IDs, 10 profile patterns, 7 general pages, all 7 in foster care |

## Washington

Restrict the mixed table to Dog and ADOPTABLE. Verify exact HTTPS PetHarbor path and county-prefixed ID. This checks syntax only. The [adoption-only view](https://data.kingcounty.gov/api/views/hxcc-uvd2.json) and [second view](https://data.kingcounty.gov/api/views/ytc8-tcih.json) shared table 15257245 with the base dataset. Exclude both as additional supply. The source's date was labeled Received on. Use dataset and row updates for feed health. No guaranteed cadence was established.

The [county adoption office](https://kingcounty.gov/AdoptAPet) routes shelter, partner-store and foster placements differently. Ask for county-approved per-animal foster inquiry routes, stable IDs across transfers, verification timestamps, a removal contract and photo licenses if outreach is approved. Keep the seven generic links out. If authorized to probe later, confirm a final HTTPS page with the right animal, actionable process and no adopted, hold or pending state.

Both metadata records carry PUBLIC_DOMAIN. [King County terms](https://data.kingcounty.gov/terms) still require prominent credit and reserve third-party rights. Omit marks and images without permission.

## Maryland

The [county catalog](https://catalog.data.gov/dataset/adoptable-pets) describes two-hour refreshes. Its animal-level URL field supplied only PetHarbor get_image.asp links. Intake time does not certify present availability. Do not construct detail URLs from an ID. The [official county adoption service](https://www3.montgomerycountymd.gov/311/Solutions.aspx?AspxAutoDetectCookieSupport=1&SolutionId=1-HUPYO) and [24Petconnect county listing](https://24petconnect.com/MontgomeryCountyAdoptablePets?at=DOG&sb=days_MaxMin) are leads for confirming a canonical detail feed.

Before any application use, implement the full [Montgomery County section 5 disclaimer](https://data.montgomerycountymd.gov/terms-of-use), review incorporated user rights, refrain from implying endorsement and support immediate termination. This is an internal evaluation. No public display approval was inferred.

## Partnership and validation

[24Petconnect terms](https://24petconnect.com/Content/24PetconnectTermsofUseNorthAmerica.pdf) restrict reuse. No listing pages or photos were crawled. [Adopt a Pet partner APIs](https://adoptapetcom.zendesk.com/hc/en-us/articles/41654139166107-Adopt-a-Pet-Partner-APIs) require partner approval and can expose full or limited details and shelter inventories. A shelter-specific key does not authorize nationwide display. [24Petconnect syndication](https://adoptapetcom.zendesk.com/hc/en-us/articles/36572326339611-24Petconnect) has import exclusions. Confirm actual county coverage before pursuing an agreement. Neither provider has granted Hooman Finder rights through this research.

Before proposing a pilot, separately approve a multi-day read-only audit. Sample every two hours for seven days, compare refresh gaps and complete-snapshot counts, and measure withdrawals, duplicate identities and link failures. Treat an interrupted, stale or empty response as unverified. Require independent permission for any third-party probes. Compare against existing authorized inventory privately. The six-hour age ceiling and 250-dog limit here are internal research bounds. They do not guarantee availability.

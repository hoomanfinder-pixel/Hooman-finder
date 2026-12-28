# Inventory qualification rehearsal

The optional step in Nationwide Matching Coverage Audit is disabled by default.
Only a scheduled or manually dispatched run on the default main branch can use it.
It requires both repository variables `INVENTORY_REHEARSAL_ENABLED=true` and
`INVENTORY_PUBLIC_SCOPE=government-aggregates-v1`. Leave both unset until approval.
Remove either to stop future runs. A manual run also runs the existing coverage audit.

## What runs

The first scope permits three fixed HTTPS requests. Two request aggregate counts
from [King County](https://catalog.data.gov/dataset/lost-found-adoptable-pets)
and [Montgomery County](https://catalog.data.gov/dataset/adoptable-pets).
The third searches up to 20 Socrata catalog entries for new government dataset
references. No provider credentials, records, photos or external pages from
results are requested. Redirects are rejected. Counts are leads only. Respect the
[King County](https://data.kingcounty.gov/terms) and
[Montgomery County](https://data.montgomerycountymd.gov/terms-of-use) conditions
before any public use. The QA output is internal operational evidence only.

Check the weekly Operations Coordinator summary for distinct dog counts or an
explicit unverified result. Verify that no private source was processed and no
dogs were inserted. A second run should restore the prior run's bounded history
and suppress repeat leads for 28 days. History contains hashes of public dataset
references, statuses, expiry and workflow identity. It grants no permissions.
A provenance failure suppresses history writes. The worker has two minutes and
cannot turn a failed underlying audit into a success.

## Restricted adapters

The authorized-provider qualification logic is exercised with synthetic fixtures
and injected transports only. The scheduled entry point has no path to provider
keys, private candidate data, service-role access, AI calls, activation or writes.
Run `node --test scripts/inventoryAgent.test.mjs` for the offline tests.

A future separately reviewed integration needs current provider scope, exact
organization authorization, verified identity read access, approved placement,
display and image rights, destination-probe permission, and revocation handling.
National pagination requires a complete snapshot within the provider-approved
request budget. A rehearsal selects at most two organizations and 250 candidates
and compares supported evidence through the existing 128-profile matcher.
Its conservative link checks can defer candidates. An estimate cannot authorize
publication. Use distinct private staging and publication states before onboarding.

## Moving one reviewed source through the pilot

The optional coverage worker remains isolated. Source management is a separate
operator action. Keep the selection, qualification, approvals and policy outside
the public repository. A report or a successful probe never confers rights.

1. Use a fresh selection containing only the intended organization. Verify
   provider scope for dry-run and source-management, current website attribution,
   placement, and explicit owner scope for each requested action. Re-run the
   private dry-run. Stop on expired evidence, ambiguity, or a failed gate.
2. Register disabled. Then use the manager's `stage-cohort` mode with one
   `--org-ids` value and `--confirm-production-change=STAGE`. This requires
   separate authorization for staging. The daily sync or a scoped sync can now
   record aggregate ingestion health without attaching shelters, updating dogs
   or marking missing dogs unavailable. Registration itself creates or resolves
   the shelter and creates a source record.
3. Refresh the dry-run after a complete observation while the selection remains
   fresh. The manager checks the latest source attempt, exact run, fetched and
   filtered totals, zero failures and zero dog writes. Matching totals do not
   prove the identities stayed constant. The public sync checks every row again.
4. Before separately approved promotion, provision the same restricted
   `RG_PILOT_PUBLIC_POLICY` JSON for management and the sync step. Use the
   rehearsal's reviewed terms and organization grant format, including explicit
   display, image, placement and probe rights, evidence reference, HTTPS website
   and approved origins. The authorization object requires an unexpired
   RescueGroups record for the exact ID and the publication action. Never infer
   this record from an API response or a test fixture. Check revocation and
   renewal dates before proceeding. Keep the controller's source-change approval
   separate. Use `enable-cohort` with one ID and explicit ENABLE confirmation.
5. Preserve the operator marker in ingestion_sources.disabled_reason even
   while enabled. It routes the pilot through per-listing checks and is not
   a permission record. Never edit source flags or the marker by hand. All
   pilots share 64 page/image requests and 90 seconds per invocation. Hold
   additional cohorts if they would compete for these checks. Confirm approved
   destinations, fresh coverage, public visibility and sitemap parity after sync.
   Unverified rows are withheld, including previously admitted listings.
6. Missing or expired rights stop the next pilot sync. They do not immediately
   withdraw older rows. On revocation, before expiration without renewal, or on
   incorrect exposure, immediately use `disable-cohort` with the exact ID and
   `--emergency-quarantine=YES-I-MEAN-DISABLE`. Verify both flags are false,
   check anonymous inventory and profiles, and refresh and verify public
   artifacts. Do not delete rows or broaden approval to work around a failure.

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

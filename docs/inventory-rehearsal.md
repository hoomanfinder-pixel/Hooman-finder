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
3. Requalify after two consecutive complete private observations at least 12
   hours apart, measured from the first observation's finish to the second
   observation's start. Both need full fetched and filtered totals, zero failures
   and zero dog writes. If a scheduled sync arrives early, the staged source is
   visibly deferred without an ingestion run or timestamp change; run the
   existing scoped sync after `deferred_until` and qualify within the original
   selection window. The public sync checks each listing again.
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

## Qualify a scoped batch from the operator workstation

Run `npm run qualify:expansion` at the repository root. This command has no
mutation mode. A batch starts with one or two approved organization IDs.
Use historical leads only to identify IDs. The command discovers current
directory metadata and quality from the complete available-dog roster for
each requested organization. It never claims a national provider scan.
The coverage baseline spans all 50 states.

Keep the existing credential file, policy, and outputs outside the checkout.
The credential file supplies `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`,
`SUPABASE_SERVICE_ROLE_KEY`, and `RESCUEGROUPS_API_KEY`. Omit `--env` to use
the operator environment. The service key is restricted by the transport
to GET requests against the configured database REST origin. The provider
key goes only to the available-dogs search endpoint. Public checks use a
separate transport. No model or enrichment job runs.

Supply a private JSON file (mode 0600) containing these reviewed fields.

- `terms` must be `2026-11-24`. Set `reviewed` and `identityReadComplete`
  only after verifying the review and access to all existing identities.
- `authorization` contains the existing `RG_RESCUEGROUPS_AUTHORIZATION_STATUS`,
  `RG_RESCUEGROUPS_AUTHORIZATION_ID`, `RG_RESCUEGROUPS_AUTHORIZATION_ISSUED_AT`,
  `RG_RESCUEGROUPS_AUTHORIZATION_EXPIRES_AT`, `RG_RESCUEGROUPS_AUTHORIZED_ACTIONS`
  and `RG_RESCUEGROUPS_AUTHORIZED_ORG_IDS` strings. Both `discovery` and
  `dry-run` must be authorized. Dry-run requires exact IDs.
- `organizations` maps IDs to the reviewed grants described above. Each
  needs `display`, `images`, `probe`, `evidence`, `placement`, `website`,
  `adoptionOrigins` and `imageOrigins`. Without a listing grant, an authorized
  roster can receive structural diagnostics only. Never derive a grant
  from returned URLs or state fields.

```sh
npm run qualify:expansion -- \
  --env="$HF_DOTENV" --policy="$PRIVATE/policy.json" \
  --org-ids="$APPROVED_IDS" --out="$PRIVATE/batch-a" \
  --coverage="$PRIVATE/coverage.json"
```

The optional coverage argument reuses a verified, revision-compatible report
up to 24 hours old after checking current anonymous counts. Otherwise the
command computes a baseline from the live snapshot. Gains compare the
same public dogs before and after each organization using 128 scenarios.
An inconsistent matching baseline stops the run. Start a fresh review with
a current snapshot if the inventory has changed.

Keep each output directory private (0700) and dedicated to one batch.
Rerun the same command to resume. The command reloads live inventory,
identities and full rosters, and checks a signed checkpoint bound to the
policy, database origin, scope and provider key. The original selection
clock remains in effect. Changed evidence can require a new batch.
Each batch allows 250 raw dogs, 20 provider requests and 64 shared public
requests within a 90-second probe window. A resumed batch retains its
probe count, start time and blocked hosts. A deferral stays withheld.
Never create repeated batches to evade a limit. If the process was killed,
verify that the PID in `.lock` is no longer running before removing that lock.
Keep temporary evidence only for the authorized review window.

Read `state.json` for stage and failures and `ranked.json` for counts,
withheld reasons and independent match gains. Require a complete run before
using any outputs. `discovery.json` records the exact scope. For a qualified
source use `<id>-selection.json` and `<id>-qualification.json` as the
manager's selection and dry-run inputs. Check the ranked reasons separately.
Before staging, confirm 25 individually verified dogs and 60 additional
suitable scenarios. Promotion independently enforces both. Rankings order
verified gains first. Where listing rights are absent, screening_only models
the structurally eligible subset with zero probes. It cannot qualify a dog.
A structural estimate in a selection never counts as a verified dog.

Compare completed batches on a shared fresh baseline without network requests.

```sh
npm run qualify:expansion -- --rank "$PRIVATE/comparison.json" \
  "$PRIVATE/batch-a" "$PRIVATE/batch-b"
```

### Private observation and turnover

Use one ID and a fresh output directory. Keep the unexpired selection
beside its signed state.json. Use the same reviewed policy and key. The
internal minimum is 720 minutes, from the earlier finish to the later
start. A scoped private observation followed by the existing daily sync
can meet this interval inside the 24-hour window. Two daily runs may
miss the deadline. Never shorten the interval, extend a timestamp or
change the daily schedule to make a run count. These observations are
an onboarding control. The [provider terms](https://rescuegroups.org/api-terms-of-service/)
continue to govern public refresh and removal.

The latest two attempts must both be successful private runs for the
same source after selection. Each full roster must have been filtered
with no failures or dog writes. Counts may vary by at most 10% of the
selected roster rounded down, capped at five, from selection and between
observations. They are aggregate ingestion evidence only.

If the signed selection or qualification expires, do not replay it or
carry its observation timestamps forward. For one already staged source,
start a fresh, read-only selection with the current exact-scope policy:

```sh
npm run qualify:expansion -- \
  --env="$HF_DOTENV" --policy="$PRIVATE/current-policy.json" \
  --org-ids="$ID" --out="$PRIVATE/fresh-staged-$ID" --refresh-staged=true
```

This mode accepts only the exact source when it is still enabled, private,
has the expected observation marker and successful latest sync, matches its
existing shelter identity, and has no dog rows attached. It derives a new
selection from the fresh complete roster and coverage snapshot. It does not
change source flags or count old observations. After that selection, obtain
two new complete zero-write observations at least 720 minutes apart, then
run the ordinary staged requalification command above using the new selection.
Promotion still requires a current operator grant, fresh sharing eligibility,
individual listing checks and production readiness.

## Resumable national discovery

National discovery can be partitioned by the RescueGroups organization-state
field while keeping the existing 20-request per-run cap. Start with uncovered
states first, then continue with the exact same ordered state list and
checkpoint path on later runs:

The provider documents `page` and `limit` for pagination, advanced search
filters, and `state` as an organization field in its [public API reference](https://api.rescuegroups.org/v5/public/docs).

```sh
npm run discover:expansion -- \
  --states="WI,OH,GA,NY,AL,NM" \
  --checkpoint="$PRIVATE/rescuegroups-discovery-2026-12.json" \
  --output="$PRIVATE/rescuegroups-discovery-latest.json"
```

Each successful page is atomically checkpointed in a sibling private data
directory. A failed, partial, inconsistent, or duplicate page does not advance
the cursor. Continuation resumes at the next uncommitted page and counts each
request attempt against the per-run budget. Completed state partitions are
not fetched again. The private aggregate report labels incomplete scans and
withholds organizations involved in cross-partition identity conflicts.
Changing state scope or order requires a new checkpoint so different searches
cannot be silently mixed.

```sh
npm run qualify:expansion -- \
  --env="$HF_DOTENV" --policy="$PRIVATE/policy.json" \
  --org-ids="$ID" --out="$PRIVATE/after-observation" \
  --staged-selection="$PRIVATE/batch-a/$ID-selection.json" \
  --interval-minutes=720
```

Use the existing manager separately for authorized operations. The command
does not change any production flags, start a sync, schedule work, grant
rights, or certify production health or spending capacity.

Compare opaque roster fingerprints against the signed original. Count a
material edit or replacement as a removal plus an addition. Apply the same
turnover bound to the total. Removed dogs contribute nothing. Only the
current roster is screened. Legacy fingerprints can demonstrate overlap
only. The first staged run performs new listing checks. A resume may reuse
an unchanged result within the original window. All current placements
must resolve and duplicate conflicts and blocked hosts stop promotion.
Require at least 70% verified to limit unresolved failures, in addition to
the absolute dog and scenario thresholds. These conservative limits are
pilot controls. Use --inspect-staged instead of the two staged flags for
a diagnostic without manager artifacts.

### Production readiness

Run the unchanged production monitor with GitHub authentication and the
latest completed sync artifact. Inspect any failures. Supply the original
monitor report and sync artifact as RG_PILOT_MONITOR_PATH and
RG_PILOT_SYNC_STATUS_PATH for enable-cohort. Preview read-only with

```sh
node --env-file="$HF_DOTENV" scripts/expansionReadiness.mjs \
  "$RG_PILOT_MONITOR_PATH" "$RG_PILOT_SYNC_STATUS_PATH"
```

The manager repeats the inventory check, verifies the signed qualification
against the two live attempts, and checks source, shelter, grant and baseline
before its conditional update. The monitor and promotion report must each
be at most 15 minutes old. Earlier selection, authorization and proof
deadlines always take precedence. A new live recheck does not extend them.

The readiness check tolerates only two reviewed empty partial sources with
no exposed dogs, pinned last successes and bounded excluded stale inventory,
plus four specific unfinished runs superseded by later completed attempts.
Every enabled source needs a recent matching result. New failures, active
runs, exposure, mismatched sitemaps, failed browser checks or unreachable
sample destinations stop promotion. Keep responding to the original alerts.
Never repin an exception without a separate investigation and review.

Before enabling, separately verify documented publication scope and included
capacity for GitHub Actions and storage, Vercel builds and traffic, Supabase
storage and egress, and provider access. Allow for a daily full roster and
up to 64 shared verification requests. Hold if current headroom or zero
incremental spend cannot be established. Inventory readiness alone cannot
certify billing, rights or owner approval.

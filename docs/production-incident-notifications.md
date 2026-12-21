# Daily production incidents

Production Monitoring keeps the 15:17 UTC schedule. It detects changes on each
run. Check GitHub Actions notification preferences for failed workflows and
issue mentions. The workflow cannot verify email delivery.

| Condition | Result |
| --- | --- |
| Complete reconciliation, passing journey and current evidence | Healthy, success |
| Verified isolated empty roster, first observation or changed condition | Contained, failure notification |
| Same verified roster failure, explicitly acknowledged | Contained, success and weekly digest |
| Missing proof, failed reconciliation, unknown error, stale anonymous data, sitemap mismatch or broken journey | Critical, failure notification |
| Verified new source success following an open incident | Recovery notice, other failures still apply |

The raw monitor always records the individual 36-hour checks. Standalone
monitoring remains strict. In Actions only the individual source decisions
are deferred to the mandatory daily coordinator. The coordinator writes its
report and state before exiting. A failed coordinator or failed upload is a
workflow failure. The existing Monday coverage workflow includes the past
seven days of verified repeats and recoveries in the weekly briefing.

## Acknowledging a failure

1. Review the daily report on main. Confirm the source identity, reason and
   exact public exposure in the operations artifact. Only a quarantined
   unverified empty roster with zero public rows for that source is eligible.
   The monitor independently verifies the registry, all anonymous dog IDs,
   the 72-hour protection and both production sitemaps on every run.
2. Copy only the desired acknowledgement IDs from the **Production status**
   section into the Actions repository variable `MONITOR_ACKNOWLEDGEMENTS`,
   separated by commas. Retain any other IDs still intended. Leave it unset
   to alert on every occurrence. An ID is an incident identifier, never a key.
3. On the next scheduled run verify the raw failures remain visible, the
   acknowledged source is in the digest, and unrelated failures still alert.
   Remove an ID to resume repeated alerts. Recovery, changes in source identity,
   last successful sync, severity band or loss of proof invalidate prior IDs.

## Recovery and access

A fresh success for the same source must postdate the observed incident.
Disabling a source or losing its evidence cannot count as recovery. A separate
main-only job with no checkout and only Issues write access mentions the owner
in a public GitHub issue with a count and a link to the run. It reuses the
open thread. If delivery fails the job fails visibly. Retry the failed job
after verifying permissions. A repeated delivery for the same run checks the
thread for its link before posting. Production credentials are never passed to
this job. The monitor uses only the public Supabase URL and anonymous key for
GETs. No changes to reconciliation, publication, matching or AI are needed.

## Verification

Run `node --test scripts/productionIncidents.test.mjs` locally.
For a read-only public check run `node scripts/publicContainment.mjs` with
the existing VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY environment variables.
The standalone summary reports aggregate exposure and sitemap differences.
It cannot acknowledge an incident or publish a notification.

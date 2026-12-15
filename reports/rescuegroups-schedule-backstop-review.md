# RescueGroups schedule delivery review

GitHub Actions is enabled. The default branch is main, the sync workflow is active, and the committed primary trigger is 11:17 UTC. Recent periodic jobs in this repository appeared many hours after their declared times. The reported workflow starts match their creation times, and a manual dispatch previously started promptly. No run was recorded for the first off-hour slot at the review cutoff. GitHub does not expose a repository-level reason for a schedule event that has yet to produce a run.

The candidate retains the regular GitHub schedule and adds one independent Vercel production Cron invocation at 13:17 UTC. The endpoint accepts only a bearer secret on GET and sends a fixed workflow dispatch to main. The backstop does not use any Supabase or RescueGroups credential. Both automatic triggers use the existing serialized workflow and a gate that skips the cycle when a successful inventory refresh and artifact publication have already completed in the daily window or within the previous 20 hours. This also covers a late refresh shortly before the next nominal slot. Manual dispatch keeps its existing behavior. Existing source verification, empty-roster protections, fraud blocking, and the sitemap generation steps are unchanged.

## Separate rollout approval

1. Verify the Vercel project's active Cron allowance and that the production cron path does not hit the SPA rewrite. A preview can verify routing and denial without a credential. Verify deployment protection permits authorized Cron traffic.
2. Provision production-only CRON_SECRET and RESCUEGROUPS_DISPATCH_TOKEN. Use a random secret and a fine-grained GitHub credential limited to Actions write for this repository. Keep the token and secret in the host's secure environment settings.
3. Review the isolated patch and deploy through the normal workflow after approval. Verify the endpoint rejects unauthenticated traffic. An authenticated production invocation dispatches a workflow that can write inventory, so use it only with approval or observe the first scheduled backstop invocation.
4. Verify the Vercel Cron invocation, GitHub workflow run origin and timestamps, source-level outcomes, duplicate gate behavior, and both generated sitemaps. The monitor excludes intentional duplicate skips from effective freshness evidence. If either scheduler fails to deliver, retain evidence from both platforms.

The existing source and write safeguards stay enabled during rollout. Rollback removes the Vercel Cron registration and candidate changes, retains the existing GitHub schedule, and revokes the dedicated dispatch credential if it is no longer needed.

## Listing-freshness standard

Aim for one completed, verified inventory cycle per calendar day. A 24–30 hour cadence accounts for the backstop window and normal scheduling delays. Provider changes can occur between polls, so assess adoption and availability changes by the next successful reconciliation. Alert at 36 hours without source verification and keep the 72-hour publication cutoff. An incomplete or unverified empty response must neither refresh verification timestamps nor mark a roster unavailable in bulk. Investigate source-specific or repeated misses before scaling traffic.

# Autonomous Operations Phase 1

## Coordinator contract

`scripts/operationsCoordinator.mjs` consumes aggregate, bounded artifacts from existing jobs. `scripts/run-operations-coordinator.mjs` is the filesystem adapter used by Actions and local fixtures. It makes no network calls and cannot invoke sync, enrichment, logo discovery, source activation, or matching.

Daily input contracts:

- `rescuegroups-sync-status.json`: existing schema v1 source-health artifact. The coordinator counts enabled/disabled sources and source insert/update totals; it retains source names only for actionable failures.
- `ai-enrichment-status.json`: aggregate run status, attempted/updated/failed counts, remaining eligible backlog, token counters, and estimated cost. No dog identifiers or content.
- `shelter-logo-status.json`: bounded run counts only. It is not represented as organization-wide logo coverage.
- `production-monitoring/report.json`: current check results. Journey checks are separated from source-freshness checks to avoid duplicate alerts.
- `coverage/report.json`: existing aggregate report. It is usable only if the existing aggregate validator and verified status both pass.
- Previous `state.json`: a 90-day GitHub artifact used for idempotent issue tracking. Same run IDs do not increment recurrence. An issue remains `awaiting_verification` if its evidence source is missing or stale.

The daily coordinator runs inside the existing Production Monitoring workflow. The existing Monday Nationwide Matching Coverage Audit adds the current verified-or-unverified coverage report to the most recent daily briefing. The queue is deterministic, capped at 100 active items, and prioritized as critical adoption-path issue, high operational risk, routine maintenance, then growth opportunity. Persisting source failures escalate after three coordinator runs. No provider retries or AI batches are initiated by the coordinator.

## Artifact trust and failure isolation

Cross-run artifact discovery is restricted to completed scheduled or manually dispatched runs from this repository's default branch and the expected workflow file. The collector verifies repository and head-repository IDs, branch, workflow path/ID, run ID/attempt, artifact/run association when supplied by GitHub, artifact name suffix, creation timestamps, and a 5 MiB size limit. The runner cross-checks the manifest against each artifact's embedded run ID and generation time, then applies the input-specific schema and freshness checks. Missing, malformed, oversized, stale, or provenance-mismatched evidence is unavailable or unverified; it is never converted to zero or healthy status. Artifact JSON is parsed as data only, never evaluated or inserted into shell commands. Markdown summaries escape untrusted fields and bound their length.

Artifact lookup, download, coordinator execution, and coordinator report upload are non-blocking additions to the existing monitor and coverage jobs. A coordinator or summary-upload failure is noted in the workflow summary but does not change the prior monitoring or coverage result. The underlying enrichment, logo-discovery, and source-sync job failure markers remain intact; telemetry-write failures do not turn otherwise successful work into failed work.

Coverage failures retain a safe diagnostic category (for example, permission denied, missing configuration, HTTP status, or pagination/count validation). Raw provider bodies, keys, URLs, dog rows, biographies, and adopter answers are not added to reports. Unverified inventory never becomes a zero-coverage finding.

## Future agent interfaces

Future agents should remain bounded workers behind the coordinator rather than continuously running loops:

- **Inventory agent:** consume source health, retry only through the existing bounded sync mechanism, require complete-roster proof before reconciliation, and keep stale listings hidden.
- **Matching intelligence agent:** consume verified aggregate coverage and the production matcher; report state and lifestyle gaps without editing scores or safety rules.
- **Shelter expansion agent:** prepare read-only, authorization-validated discovery reports; manual approval remains required before onboarding or publication.
- **Data-quality agent:** report missing or conflicting facts with provenance; never convert estimates into confirmed evidence.
- **Website reliability agent:** consume production monitor checks and official-link samples; do not modify destinations or bypass CSP/security.
- **Growth agent:** use privacy-reviewed aggregate events and inventory metrics only. Any paid model or new analytics source requires separate budget and privacy approval.

## Activation after approval

1. Review the feature-branch diff and run the repository CI checks.
2. Open and approve a PR into `main`; do not activate by copying workflow files manually.
3. Once merged, the existing daily monitor schedule emits the daily report and state artifact; the existing Monday coverage schedule emits the founder briefing. Open **Actions → Production Monitoring → latest run → Summary** for the daily briefing, and **Actions → Nationwide Matching Coverage Audit → latest Monday run → Summary** for the weekly founder briefing. The small JSON/state artifacts remain available for audit and recurrence tracking; the founder does not need to download them to read the summaries. No manual dispatch or production database change is needed.
4. Review the first Actions summaries to confirm downloaded artifact paths and schemas. Missing or expired inputs must appear as unavailable; they must not be treated as healthy.
5. Use authenticated read-only access to review the Angels Among Us and Woofs and Wags source diagnostics. Keep the existing 72-hour visibility cutoff and complete-roster checks. No source is disabled or manually retried by Phase 1.

Incremental infrastructure is limited to short Node.js steps in the existing Ubuntu jobs and aggregate artifact storage (90-day retention). No new service, always-on process, paid API call, workflow permission, database table, or schema is introduced.

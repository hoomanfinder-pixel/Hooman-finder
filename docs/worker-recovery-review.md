# Worker recovery after an interrupted collection

On December 23, a repository-free Codex Cloud review examined the public collector, policy and tests at [e4c2122](https://github.com/hoomanfinder-pixel/Hooman-finder/blob/e4c2122127d2940f9dfc1f12b15ad43944c06757/scripts/worker/collect.py). It performed static analysis. The reproduction and tests below were executed separately on an isolated checkout. This is a reproducible defect in the draft worker. No production outage was observed.

## Evidence

Given a valid checkpoint on run 17 and five collection failures on runs 18–22, the old restore loop on run 23 inspected only runs 22–18. It raised “no recoverable checkpoint” before task selection. Each new failed run pushed the checkpoint farther out of reach. A failed first collection also prevented a clean start. In the opposite direction, the old loop could walk past a failed run whose reservation had been deleted. That could repeat previously reserved work.

## Proposed change in this draft

Read the branch history newest first and validate the workflow, branch, repository and ordering. Prefer a verified result, then an interrupted checkpoint. For an artifactless failure or cancellation require the original attempt's independent GitHub job record, matching run, SHA and job name, with exactly one “Reserve one task” step marked skipped. A completed, failed or unknown reservation cannot authorize rollback. A successful run with no result still blocks recovery. Initialize only after traversing the full available history without a prior reservation.

The 90-second collector limit remains. Stop for review after three pages or 20 non-skipped predecessors. Longer outages, missing job data and expired history still need a trusted private archive or manual recovery. GitHub cannot attest to deleted entire runs from an empty listing alone. Never delete the state to clear a recovery failure.

## Regression evidence

Run `python3 -B scripts/worker/test_collect.py` from the repository root. Mocked GitHub responses reproduce the five-run cutoff and failed bootstrap. Against the original collector the new cases produced four failures and four errors, including the rejected five- and six-run recoveries. The patched suite covers initial startup, four to six failed collectors, 101 skipped runs, page truncation, missing reservation proof, expired artifacts, duplicate artifact names, mismatched provenance and bounded refusal. No credential or live endpoint is required.

# Isolated operations worker v1

This worker reads the existing Nationwide Matching Coverage Audit and produces two bounded analyses. It runs independently on GitHub Ubuntu runners. A branch push exercises the worker once. Daily execution remains off pending separate approval. No coding model is connected.

## What runs

1. Read [policy](../operations/policy.json) and [backlog](../operations/backlog.json). The latter holds stable IDs, initial status, dependencies, priorities, approval blockers, starting evidence and completion criteria. Lower priority numbers run first.
2. Verify offline tests, then restore the last trusted result or interrupted reservation for the same workflow, branch and event. Main and branch histories are separate. A missing successful result and reservation stops the job. The collector checks up to five prior non-skipped runs in the last hundred. Expired state, ambiguous history and failed provenance require review. Never use a pull request artifact as a bootstrap.
3. Read the latest main audit. Require a successful schedule or manual dispatch in this repository, exact workflow, run and attempt, matching SHA and digest, and one bounded report member. Verify with the existing Operations Coordinator provenance helper, aggregate validator, matcher and profile signatures, 50 state totals and an eight-day age limit. A failed audit never becomes zero dogs. The collector does not request dog records.
4. Select at most one authorized task and persist a reservation before running it. Only HF-005 and the analysis portion of HF-007 have handlers. A changed snapshot makes the dependent plan due again. Neither handler edits application code. Progress is keyed by audit run and attempt. The next invocation after both reports is idle until a fresh audit arrives.
5. Inspect the job summary or the named result artifact for the date, outcome, evidence, actual output, checks, cost and approval blockers. The step summary records test success. An idle report means the two read-only analyses are current. It does not mean the entire backlog is done. An infrastructure failure before task selection is a failed Actions job and may have no founder report. No outbound message is sent.

The existing Operations Coordinator still owns daily operational incidents, recurrence and weekly briefing. Keep the source visibility and reconciliation rules in place. PR #45 adds verified containment and acknowledgement handling. PR #44 adds a gated government survey and synthetic provider rehearsal. Neither PR is required for this worker. Resolve any vercel.json conflict by retaining all three false branch entries. Keep AI enrichment disabled and both inventory gates off.

## State and failure handling

- GitHub stores worker-checkpoint-RUN-1/state.json and worker-result-RUN-1/{state.json,report.md} as artifacts for 90 days. Each snapshot carries forward up to 90 transitions and all 12 task states. Join state tasks to backlog by ID. The state ledger is independent of the Coordinator state. There is no repository write token.
- A single workflow concurrency group serializes branch and main runs. Only initial attempts execute. Use a fresh invocation after an interrupted run. Locally use the Python supervisor for an OS lock. Local and hosted histories do not mix.
- A reservation counts as an attempt, including interruption. Two failed attempts open the circuit for that task and snapshot. Invalid or absent evidence has a separate two-attempt counter that resets on verified input. Repeated incidents share task and evidence identity. The breaker still checks for new evidence. It does not create issues or send alerts. Only deterministic, idempotent outputs are allowed. If interrupted after computing a result but before upload, one replay may occur.
- The job limit is four minutes. The collector has 90 seconds, each GitHub request has 12 seconds, and the reserved task has 30 seconds. No polling loop, package install or provider retry runs inside a job.
- Actions has contents read and actions read only. The GitHub token is supplied to the collector for API reads. Checkout does not persist credentials. Actions are pinned. Report handlers take no token, shell command, URL or model response from inputs. They only render locally defined labels, counts, timestamps and numeric IDs. Never upload .worker/input.json, a raw log, environment dump or arbitrary file tree.
- Public repository maintainers remain a trust boundary. Anyone able to change the workflow itself could change its behavior. Main had no effective branch rules at inspection. Require human review of policy, workflow and collector changes. No branch protection, secrets or permissions were changed.

## Local reproduction

Use Node 22 or 24 and Python 3.9+ on macOS or Linux from the repository root. The collector uses an existing authenticated GitHub CLI session with read access to Actions artifacts. Skip the collector for offline tests.

```sh
node --test scripts/operationsWorker.test.mjs
python3 -B scripts/worker/test_collect.py
python3 scripts/worker/collect.py
python3 scripts/worker/local.py
python3 scripts/worker/local.py
python3 scripts/worker/local.py
```

Check .worker/report.md and .worker/state.json after each invocation. These local files are ignored. Run the collector again before a new audit. Do not copy local state into a hosted run.

## Approval and rollback

The review branch is ops/isolated-worker-v1. Vercel deployment is disabled on that exact branch. Scheduled execution needs a reviewed merge and separate explicit approval to set HF_WORKER_DAILY to approved-v1. The proposed daily cron is 23:37 UTC (18:37 EST or 19:37 EDT), subject to Actions delays. The weekly input may arrive later. The worker has no connection to the existing ChatGPT schedules.

To stop, cancel an active job and disable the workflow or set HF_WORKER_STOP to 1. Any nonempty stop value blocks future jobs. Unset HF_WORKER_DAILY to prevent daily work. Locally set HF_WORKER_STOP=1. To abandon review, stop pushing the branch. After a future approved integration, revert the worker changes by reviewed PR while preserving other preview safeguards. No database rollback or token rotation is part of normal disablement.

## Compute and engineering handoff

Use [standard public-repository runners](https://docs.github.com/en/billing/concepts/product-billing/github-actions) only. No larger runners, paid storage configuration, paid API or subscriptions were enabled. The account billing endpoint was unavailable with current scopes. No private-repository allowance is assumed.

The disabled engineeringRequest export in scripts/worker/engine.mjs emits only a fixed HF-009 synthetic accessibility review request with zero budget and human-reviewed output. It accepts no free-form instructions, secrets or URLs. It has no transport, patch importer or auto-apply path. HF-003 requires a verified [Codex cloud environment](https://developers.openai.com/codex/cloud/) with this repository, an included usage allowance and a supported scheduled launch. Neither existing ChatGPT schedule exposed a verified cloud selector. A local CLI does not supply hosted authentication. [Headless Codex](https://developers.openai.com/codex/noninteractive/) would require separately authorized CI authentication and cost enforcement. A [free-tier API](https://ai.google.dev/gemini-api/docs/pricing) also requires a credential, approved data terms and enforced limits. No provider was provisioned. Before implementation, isolate the runner from production credentials, disallow workflow and policy edits, supply only cleared synthetic inputs and require human review of any proposed diff.

## December 21 rehearsal

[The first hosted run](https://github.com/hoomanfinder-pixel/Hooman-finder/actions/runs/50937930725) produced the [placement analysis](../operations/coverage-2026-12-21.md). [A fresh runner](https://github.com/hoomanfinder-pixel/Hooman-finder/actions/runs/50938274187) restored that result and produced the [scenario plan](../operations/scenarios-2026-12-21.md). The linked Markdown files are local reproductions of the same analyses from [the verified aggregate](https://github.com/hoomanfinder-pixel/Hooman-finder/actions/runs/50920208218). The hosted artifacts carry the independent run identifiers.

Compared with the December 17 baseline, the counts stayed at 15 states with dogs and 35 without. This does not establish that every state's membership stayed the same. Of 5,372 simulated profile and state combinations without a suitable match, 4,480 (83.4%) were in empty states. Evaluate Maryland and Washington authorization first because both are empty and correspond to the two government research leads already scoped in #44. Do not count either as usable inventory yet.

Virginia accounts for all 12 cases with no eligible dog in represented states. California had eligible dogs for all 128 cases but no suitable match in 111. Before changing any weights, inspect hard exclusions on synthetic Virginia cases and test evidence completeness on California cases. These counts measure scenario coverage only. They cannot determine demand or establish the cause of a mismatch.

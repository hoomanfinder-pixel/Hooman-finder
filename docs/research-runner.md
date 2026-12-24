# Isolated county research runner

The [December 24 result](../operations/research/2026-12-24-county-review.md) came from an isolated local supervisor with a repository-free Codex Cloud reasoning turn. No new Actions workflow, production schedule, source activation or AI enrichment setting is required. HF-006-MD-WA is a narrow research assignment. HF-006 production onboarding and HF-003 engineering remain blocked.

## Operation

Use a private local checkout with Node 22+, Python 3.9+ on a Unix host and the ChatGPT-authenticated Codex CLI. Tested with CLI 0.179.0. No API key. Keep the inventory flags unset. The one-shot command is `python3 -B scripts/research/run.py --once`. Completed assignments in operations/research also suppress replay on a fresh checkout. The included assignment is complete. Any further collection requires an approved assignment ID in the supervisor and collector, a reviewed query scope and current terms. Do not commit the runtime directory.

The runner locks .worker/research, selects a fixed assignment and uses the Inventory Agent's existing safe request transport. It accepts only the two fixed county APIs, eight GETs, no redirects, no destination requests, 500 kB per response and at most 250 rows per source. It checks counts, identity uniqueness, predicates, a stable metadata revision and six-hour freshness. It sends only numeric aggregates and a constant instruction. The cloud prompt has no checkout, credentials, URLs, raw animal rows or source text. Model output must match a fixed schema and remains untrusted advisory data. Never execute it.

The supervisor checks Plus status, both usage windows below 80% used and no reported credit balance. Time limits are 20 seconds for usage, 65 for collection and 165 for the single Cloud invocation. This is conservative preflight, not a provider-enforced cost cap. Do not use with paid fallbacks or automatic reload. Setting HF_WORKER_STOP=1 in the launcher blocks new invocations. Cancel the Cloud task separately if already submitted. Inspect any reservation without a result manually. No automatic resubmission. The local lock and state cover only that checkout. No shared credential or repository write token is installed.

## Execution options

| Option | Execution and isolation | Setup and spending |
|---|---|---|
| Tested Plus path | Local launcher selects work and records results. [Codex Cloud](https://learn.chatgpt.com/docs/cloud) reasons in a repository-free session. | Included usage on this account. For continuous operation place one trusted launcher on an already available always-on host, log in there separately, preserve its private state and configure its timer only after approval. Never copy login files into Actions. |
| [ChatGPT web scheduled task](https://learn.chatgpt.com/docs/automations) | Can run an independent research brief with uploaded evidence and available tools while the laptop sleeps. Cannot access the local queue or prove it ran these adapters. | Lowest setup for a recurring brief. Requires choosing a cadence and providing approved evidence. No schedule was created. |
| Separate private Actions runner with [GPT-5 nano](https://developers.openai.com/api/docs/models/compare?model=gpt-5-nano) | A reviewed scheduled job could send the same numeric packet to the Responses API. No production secrets or permissions. | Needs explicit budget approval, a project-specific key and a durable usage counter. At $0.05/$0.40 per million input/output tokens, 2,000 input plus 1,000 output tokens costs $0.0005 excluding hosting and tools. Enforce token caps, one submission and no automatic retries. No API integration enabled. |

[Plus usage and credits](https://help.openai.com/en/articles/12642688-chatgpt-rate-card-for-plus-pro-and-business) are separate from API billing. A successful CLI Cloud turn does not demonstrate a recurring hosted Codex environment. Tests use no network or model calls. Run npm test, python3 -B scripts/research/test_run.py and python3 -B scripts/worker/test_collect.py.

# Founder operations report

2026-12-22T00:42:09.190Z · Run 1797900129184 · Policy v1

## HF-007 — completed

Verified at 2026-12-21T22:59:58.868Z from [coverage run 50920208218-1](https://github.com/hoomanfinder-pixel/Hooman-finder/actions/runs/50920208218).

963 public dogs in 15/50 placement states. 35 states have no inventory.

4480 profile/state combinations lack inventory. Among the 1920 in represented states, 892 lack a Good or Strong fit. 12 have no eligible dog and 880 have eligible dogs below the suitable tiers.

### Regression cases from the reported underserved profiles

- Townhouse with preschooler and cat — 114/120 without suitable matches, 2 with no eligible dogs, 120 without Strong matches.

- Very low-management household — 111/120 without suitable matches, 2 with no eligible dogs, 120 without Strong matches.

- Apartment novice, allergy-sensitive, long workday — 103/120 without suitable matches, 2 with no eligible dogs, 120 without Strong matches.

- Apartment cat household — 84/120 without suitable matches, 0 with no eligible dogs, 116 without Strong matches.

- House with school-age children, dog and cat — 56/120 without suitable matches, 0 with no eligible dogs, 116 without Strong matches.

- Retired quiet household — 54/120 without suitable matches, 2 with no eligible dogs, 107 without Strong matches.

- Small-animal household — 47/120 without suitable matches, 0 with no eligible dogs, 109 without Strong matches.

- Older children and cat, moderate lifestyle — 45/120 without suitable matches, 0 with no eligible dogs, 108 without Strong matches.

Start with the highest missed counts. Replay the eight synthetic size and age variants with missing, confirmed and conflicting household evidence. Assert that missing facts never become confirmations and unsafe cases stay excluded. Compare eligible and suitable counts separately before proposing changes. Counts describe simulated profiles, not user demand.

Checks include policy, state and evidence validation. Aggregate checks passed.

Model calls and model spend remain zero. Paid budget $0.

## Blockers and approvals

- HF-001 — Lauren must approve merge and production rollout of #45.

- HF-004 — Private provider review needs an authorized environment. Any retry or source change requires Lauren.

- HF-003 — Lauren must approve a credential-free coding sandbox with included usage and review-only output.

- HF-002 — Lauren must approve merge and separately approve the government survey.

- HF-006 — Lauren must authorize live discovery and any separate onboarding.

- HF-008 — Lauren must approve any outreach, processing or reactivation.

- HF-009 — Isolated coding environment required. Production changes require Lauren.

- HF-010 — Lauren must approve outreach.

- HF-011 — Lauren must approve rights, automation and publication.

- HF-012 — Research executor pending. Lauren must approve experiments and costs.

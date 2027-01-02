---
section: changed
---

- **Unrelated CI failures no longer burn revise rounds.** During a CI-only revise round, builders can report a failure not caused by their change via `factory_report_unrelated_ci` with structured evidence (failing test, local check, and reason). The factory reruns failed GitHub Actions jobs once per head commit (or falls back to the existing re-trigger for non-Actions statuses) without counting a round or holding an agent slot, records flaky passes with the builder's reason, shows the report to the reviewer, and falls back to a counted revise round with both failures if the same head fails again or if GitHub refuses the rerun. Revise rounds that end without a new head commit and without that structured report no longer re-judge the same CI run.

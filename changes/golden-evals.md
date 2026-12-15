---
section: added
---

- **`pnpm eval:golden` runs the golden tasks** (for developing Agent Rishi). Each of the 11 tasks from this repository's history is given to an agent through Agent Rishi, in a snapshot of the commit before it, and graded by its checks there; the report has each task's result, tokens, cost and time, and compares with an earlier one. `pnpm eval:golden --check` checks the dataset itself without a model. See `docs/evals.md`.

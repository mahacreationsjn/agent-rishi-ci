---
section: added
---

- **The factory's reviewer can prove each rule instead of judging the whole.** With `REVIEW_PROOF` on (off until a measured run shows it finds more without more false alarms, `docs/evals.md`), an `approve` lists every acceptance criterion and spec rule with how it was checked, and `factory_submit_review` refuses one that leaves a rule out or, for a risky change, only read one. Agent Rishi decides the risk from the changed files and the spec, puts the pull request's comments in the reviewer's brief (trusted people's must each be answered, everyone else's are untrusted input) and sends the trusted comments still open back to the builder with the next revise request. (#169)

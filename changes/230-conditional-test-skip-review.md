---
section: fixed
---

- **Conditional test skips wait for the reviewer.** Test-integrity findings a reviewer may settle (a conditional skip, fewer assertions, a removed test file) no longer fail the `tests` merge check before a review exists; they wait as `pending`, and the reviewer's brief names the files and what was found so its note answers for each. Other findings still fail at once, and a docs-only change with such a finding gets a reviewer instead of waiting.

---
section: added
---

- **CI speed check automation template.** Adds a built-in, opt-in monthly automation template (`ci-speed-check`, GitHub projects only, 3rd of each month at 05:00) that measures the last 10 successful pull-request CI runs, stops when the median is 10 minutes or less, reports extra CI minutes without opening a PR on private repositories, and on public repositories opens at most one small speedup PR with proof no test files are lost and never merges.

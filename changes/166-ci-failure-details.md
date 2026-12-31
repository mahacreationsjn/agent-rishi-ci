---
section: fixed
---

- **Factory CI failure details and retries.** When CI fails on a factory pull request, the revise request now names the failed check, job, failing tests or error, and run link (including GitHub Actions runs in another repository that `gh` can read), with up to 60 secret-redacted log lines quoted in a `<ci_log>` block as input data rather than instructions — or notes the link when the log cannot be read. Cancelled runs, jobs that timed out before starting, and runner `error` statuses no longer start revise rounds: the factory requests a new run up to twice before handing the item to you. When a re-run on the same commit passes after a failure, the item notes which test failed only once to help spot flakes. Every check and commit status on the exact head commit must be green; pending, missing, or older-commit statuses never count as green.

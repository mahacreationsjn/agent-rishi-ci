---
section: fixed
---

- **Full CI failure diff in builder excerpts.** When extracting a failure excerpt from a CI job log, the long window now goes to the first error block (the assertion or error line, its diff, and its stack line) instead of an earlier test progress-list line (`×`, `✗`, `✕`), which only contributes the failing test's name. Duplicate `##[error]` annotations repeating an error already shown are omitted while keeping the 60-line limit and secret redaction.

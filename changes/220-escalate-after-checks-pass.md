---
section: changed
---

- **Protected-area pull requests go green before asking you to merge.** They now go through CI, the independent review, and revise rounds within `maxFixAttempts` first. While waiting, the item's note says what it awaits and nothing is added to your Inbox. Once every other check passes (or is skipped, such as no CI with `requireCi` off), the question names the CI commit, review verdict and reviewer, and protected paths (with judgment-changing files such as CI workflows or factory review/check code in the first line). If revise rounds run out, the item fails as needing help instead of asking to merge. A new head after an escalation or a ready-to-merge question withdraws it until the new head is green again. Existing `escalated` items stay as they are.

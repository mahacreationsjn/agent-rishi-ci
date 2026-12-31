---
section: added
---

- **Factory builds and reviewers switch providers at a usage limit.** When an in-progress builder or reviewer hits a usage limit whose reset is further away than **Wait before switching** (default: on, 30 minutes, under factory **Settings → Agents**), the factory stops the old agent cleanly and moves the work to another eligible provider. Builders take over the existing worktree, branch and open pull request — keeping uncommitted, untracked and ignored files, spec/approval state, revise rounds, cumulative spend and queued factory requests — and archiving the old session never removes the active worktree or branch. Switches respect model profiles, budgets, billing safety (never moving to a token-billed provider where the current one isn't), a cap of two switches per item, and cross-provider review preference, and report once on the item and once in the inbox.

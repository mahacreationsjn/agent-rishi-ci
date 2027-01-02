---
section: added
---

- **Server-driven related tests for the factory.** The software and dark factory now find and run the tests that depend on a pull request's changed files (Vitest and Jest, behind one small adapter interface) on the pull request's exact commit in the builder's worktree, controlled by **Run related tests** beside **Run the project's checks** (on by default; inactive without a supported runner). Failures name the failing tests and start a normal revise round; past 200 related test files or a 2-minute discovery timeout, CI decides when configured (without CI they run anyway within the session's time limit). (#221)

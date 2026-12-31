---
section: added
---

- Added an opt-in project setting (**Keep the project folder's default branch up to date**, off by default) and user-managed local or WSL checkout folders under **Project → Settings → Default branch folders**. After merges (including PRs merged on GitHub) or on regular sync, eligible folders are updated strictly via a hook-free fast-forward to the exact checked commit, leaving dirty, ignored-file-conflicting, local-commit, submodule/LFS, or in-use folders untouched and raising an inbox notice only after a folder stays behind for 7 days.

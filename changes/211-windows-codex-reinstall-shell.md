---
section: fixed
---

- **Factory install commands match the session's shell on Windows and note sandbox network limits.** Briefs for agents running PowerShell on Windows (such as Codex, Gemini CLI, and Antigravity CLI) now use `$env:CI='true'; pnpm.cmd install --frozen-lockfile --config.confirm-modules-purge=false` and `$env:CI='true'` instead of POSIX `CI=true pnpm ...`, avoiding both PowerShell syntax errors and blocked `pnpm.ps1` shims, while agents with a POSIX shell on Windows (such as Claude Code via Git Bash) and Linux/macOS keep POSIX wording. For providers whose sandbox starts without network access under Auto (Codex), briefs and environment-blocked review replies also note in one sentence to request network access with installs and network-failing commands.

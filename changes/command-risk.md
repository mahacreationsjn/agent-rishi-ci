---
section: security
---

- **A command Agent Rishi can't read for sure now asks, at Auto and Full.** Unusual quoting, braces, variables or options could hide a delete, a write outside the worktree or a read of your credentials from the check. Agent Rishi now asks about such a line and says why. Ordinary commands, loops and scripts run as before; expect a question now and then that you didn't get earlier.
- **More ways to reach outside the worktree are recognised:** links made to other folders, `mv` of files from elsewhere, output options of many tools, tools pointed at another project, commands run by `sed`, `awk`, `sqlite3`, `xargs` and terminal multiplexers, and scheduled tasks.
- **Claude Code's hooks and OpenCode's plugins ask at every level when an agent writes them**, like Cursor's and Gemini CLI's allow-lists already did: they would run in later sessions without asking.
- **`$TMPDIR` counts as the temp folder only where it is set.** Where it isn't, `$TMPDIR/x` is `/x`, so writing or deleting it asks.

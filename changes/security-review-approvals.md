---
section: security
---

- **More of what agents run is judged as it really is.** git's shortened options (`git push --mirr`) and its `--namespace` option, NotebookEdit's notebook path, wildcards that could name a secret file or an agent's own permission file, files written through a link out of the worktree, patches and unpacked archives that could add an agent's permissions, and Claude Code's name for an MCP server whose name has other characters.
- **Read-only sessions are stricter.** A repository's own script with the name of an allowed program (`./cat`), and checks with options that write files or load programs (`go test -exec`, `eslint -o`, `pytest -p`, `tsc` without `--noEmit`), are refused. OpenCode's read-only sessions refuse what every level asks about, such as reading an agent CLI's login.
- **Agent Rishi's own MCP tools are trusted by what the agent reports,** never by a title or arguments the model writes.

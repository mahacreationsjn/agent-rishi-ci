---
section: security
---

- **Commands typed into an open terminal are judged.** `tmux send-keys`, `tmux run-shell`, `screen -X stuff` and the like are read as the command they run, so they ask when it would.
- **Codex patches that move a file out of the worktree ask.** Only the old path was checked before.
- **Read-only sessions can't run programs through git.** `git -c` takes only display settings there, and remotes that start a helper program (`ext::…`) are refused.

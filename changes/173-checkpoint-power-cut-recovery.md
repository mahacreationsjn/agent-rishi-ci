---
section: fixed
---
- Turn checkpoints now pass Git command-line `core.fsync` options (`loose-object,reference` with `fsyncMethod=fsync`) so checkpoint objects and refs are flushed to disk without altering your Git config.
- After an unclean stop, Agent Rishi checks each project repository on the machine that hosts it: damaged loose refs under `refs/agent-rishi/` are moved aside into `~/.agent-rishi/quarantine/git-refs/` (never deleted), marked lost with undo offering the previous checkpoint, and followed by a retry of `git fetch`.
- User-owned damaged branches, tags, remote refs, `HEAD`, index, objects, and worktrees with empty metadata files are reported in one Inbox message with read-only inspect commands and are never modified.
- Failed fetches are now classified: offline fetches continue from the local branch with a note on the session, while damaged repositories block new worktrees instead of silently starting from a stale base.

---
section: fixed
---

- **Ignore non-process PIDs in `isAlive` and report git stdout/signal on failure.** `isAlive(pid)` now returns `false` for `0`, negative, and non-integer PIDs instead of probing the caller's process group with `process.kill(0, 0)`. Failed `git` commands now include scrubbed stdout (when stderr is empty) or the terminating signal instead of saying only `no output`.

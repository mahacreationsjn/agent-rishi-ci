---
section: security
---

- **One wrong message from an agent CLI no longer ends the runner.** A call that reuses an ended call's id is judged as a new one, and Cursor is put back in its read-only mode when it leaves it by itself.
- **The runner's browser uses Chromium's own sandbox** where the system allows it.
- **The Claude Agent SDK is installed only when its hash is the tested release's,** and without install scripts.
- **Containers keep at most 20 MB of log,** and one whose disk can't be measured three times in a row is stopped.
- **Quitting the desktop app closes its SSH tunnels.**
- **Diffs and files say when they hold invisible characters.**

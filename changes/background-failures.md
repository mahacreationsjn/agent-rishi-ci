---
section: fixed
---

- **A failure in background work no longer stops the server.** If Agent Rishi couldn't read its database or a file for a moment (a full disk, for example) while it checked a schedule, team and planning runs, GitHub, budgets, the video queue, wake-ups or restart recovery, the whole server could stop. It now logs the problem and tries again.

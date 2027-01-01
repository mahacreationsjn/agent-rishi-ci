---
section: fixed
---

- **Re-detect CLI versions after update timeouts.** When an agent CLI update hits its runner deadline or the server's update request times out, Agent Rishi now re-detects (or uses the already-detected) installed version instead of reporting the previous version, so Settings and `cli-updates.json` reflect what is actually installed.

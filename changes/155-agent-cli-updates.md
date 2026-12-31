---
section: added
---
- Agent CLI update checks and safe updates in **Settings → Providers** (#155):
  - Checks installed CLIs (Claude Code, Codex, OpenCode, Gemini CLI, Antigravity CLI, Cursor) once a day and non-blockingly on **Refresh models**, using official npm `dist-tags.latest` where published and reporting WSL/SSH target versions without auto-updating remotes.
  - Adds the **CLI updates** setting (`Update by itself`, `Tell me` default, `Off`). **Off** stops only the daily check and automatic updates; **Check now** and **Update now** still work when pressed.
  - Updates one CLI at a time only while nothing in Agent Rishi uses it (and skips automatic updates when an external CLI process is running), confirms self-update commands via `--help` (including `codex update` for standalone Codex installs), reports system-managed and unknown installs with their command instead of forcing them, and enforces a bounded lock timeout.
  - Rolls back (for npm installs) and skips a version only when proven broken (won't start, no usable version, or signed out after previously being signed in). Network/timeout/usage-limit checks keep the new version as unverified and re-check later. Interrupted updates re-detect what is installed on the next start.

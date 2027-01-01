---
section: added
---
- **Your agent CLIs can stay up to date.** **Settings → Providers** checks the installed CLIs (Claude Code, Codex, OpenCode, Gemini CLI, Antigravity CLI, Cursor) once a day and when you press **Refresh models**, and shows the versions found on WSL and SSH targets, which it never updates.
  - **CLI updates** is *Tell me* (the default), *Update by itself* or *Off*. *Off* stops only the daily check and automatic updates; **Check now** and **Update now** still work.
  - One CLI is updated at a time, and only while nothing in Agent Rishi uses it. An install that isn't yours to change (a system package, a folder you can't write to, one Agent Rishi doesn't recognise) is shown with its command instead.
  - An npm install goes back to the old version when the new one is proven broken: it won't start, has no usable version, or lost its sign-in. A check that only failed on the network or a usage limit keeps the new version and looks again later.

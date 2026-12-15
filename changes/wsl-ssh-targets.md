---
section: added
---

- **Sessions in WSL and SSH targets.** A project can now run its agents in a WSL distro (from Windows) or on an SSH host, not only on this machine or in Docker. Every session gets its own clone of the project's `origin` there, and agents use that machine's CLIs and sign-ins. Sessions go on after the server or the machine restarts, files attached to messages are sent along, and archiving a session removes its clone unless it holds work that wasn't pushed. The machine needs the same version of the Agent Rishi CLI. A project that was already set to such a target has been running on this computer; its new sessions now run in the target. Teams whose roles write code, forks and API-key connections still need the Local target.
- **Workspace roots.** The folder a target keeps its projects in is now used, and a project can have its own (**project page → Settings → Execution**).

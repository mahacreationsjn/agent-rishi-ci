---
section: added
---

- **Agent sandbox on Linux and WSL.** Settings → General → Agent sandbox runs a project's agents, checks and setup commands in an OS sandbox (Bubblewrap): they can write only their own folder and don't see your other projects, other agents' sign-ins or cloud credentials. Off by default. See [the agent sandbox](docs/security.md#the-agent-sandbox) for what it doesn't cover.

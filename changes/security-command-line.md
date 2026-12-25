---
section: security
---

- **`agent-rishi` talks only to its own server.** `agent-rishi`, `stop`, `network` and `backup` have the server on the port prove that it knows the install token, and change nothing when that isn't clear.
- **Self-update never uses the public npm registry,** where Agent Rishi isn't published. The Docker image installs exactly the locked versions of its dependencies, without their install scripts.
- **Releases are built from what was checked.** The release script stops when the tree changed meanwhile, and adds installers to a release only from its tagged commit.

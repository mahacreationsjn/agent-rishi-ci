---
section: security
---

- **The agent sandbox closes a way out through git.** An agent could add a file to the repository's `.git` folder that pointed later git commands at settings of its own. Two small files (`commondir` and `config.worktree`) now hold those places; they change nothing for git.
- **Agent CLIs are no longer probed in the shared temp folder.** Another user of the same computer could have put settings there for them to load. They start in a folder only you can write.

---
section: security
---

- **Vault values stay out of stored text in every form:** when they arrive in small pieces, when JSON escapes them, when a cut goes through them, and in a setup command's output. Agent Rishi's own tokens and the server's log are covered too.
- **`share_to_chat` refuses a file that holds a Vault value,** and OpenCode's error output no longer quotes the keys it was started with.
- **A team role can't write Agent Rishi's project files or an agent's settings,** which an edit asks you about.

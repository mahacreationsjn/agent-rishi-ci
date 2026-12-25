---
section: security
---

- **Stopping or restricting a session works while it is still opening.** Lowered permissions apply before anything else, and a session that can't take them is stopped instead of going on with the old ones.
- **A session that ends loses its access at once**, also when its process died by itself.
- **A key you removed from the Vault or a connection stops the sessions using it** before their next message.
- **A background process an agent left in its worktree is ended with the session** on Linux and macOS too.

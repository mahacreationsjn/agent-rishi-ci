---
section: fixed
---

- **Agent Rishi starts with a locked keychain.** On macOS it waited for the keychain to be unlocked, for ever if nobody did, and didn't open. Now it starts after five seconds with the Vault locked, and opens the Vault once you answer the keychain's question. If you unlock the keychain another way, start Agent Rishi again.
- **Claude Code on an API key works on Linux.** Its commands needed a program (`socat`) that most computers don't have, so none ran, and it left empty files in your home folder, among them a `.bash_profile` that hid your own shell settings. Agent Rishi now adds the key on the way instead of handing it to the CLI, so neither happens. If you ran such a session before, delete an empty `~/.bash_profile` and `~/.zshrc`.
- **Environment secrets with ordinary names reach Claude Code and Gemini CLI on an API key.** Both CLIs drop variables that look like credentials (`NPM_TOKEN`, `STRIPE_SECRET_KEY`, `DATABASE_URL`) from their commands there, also ones you had granted.

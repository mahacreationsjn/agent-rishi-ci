---
section: fixed
---

- **Agent Rishi starts with a locked keychain.** On macOS it waited for the keychain to be unlocked, for ever if nobody did, and didn't open. Now it starts after five seconds with the Vault locked, and opens the Vault by itself once you unlock the keychain.

---
section: fixed
---

- **The Vault no longer loses everything at a restart on Linux.** Without a Secret Service keyring its key went to the kernel's memory, and the Vault was locked for good after the computer restarted. It now says that it needs a keyring. A Vault an earlier version made that way warns you while its key is still there, and moves the key once a keyring is installed.
- **Environment secrets reach the sessions you grant them to.** They were saved and granted, but never given to a session. Names that decide how programs run, and the ones an agent's CLI would sign in with, are held back, and the activity says so.
- **A changed or withdrawn secret counts at once.** The session gets the new value with its next message, and one that lost a secret while it works is closed.
- **A connection whose key was deleted or is no longer granted** isn't shown as verified any more.
- **Old values leave the database.** The encrypted copy of a replaced or deleted secret is wiped from its files, and a secret an agent printed no longer stays readable in the runner's journal.
- **`keyctl print`** asks before it shows a key from the Linux keyring, like the other keychain commands, and a value with a shortened integrity check is refused.

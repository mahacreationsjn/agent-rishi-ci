---
section: security
---

- **The agent sandbox on WSL and SSH targets hides the other runners and every workspace root's other projects**, also ones added later.
- **Clearing or changing an SSH target's fingerprint ends the trust in the old key**, X11 and Kerberos are never forwarded, and attached files are kept in folders only the target's user can open.
- **A target edited while a session connects is never reached with its old settings.**

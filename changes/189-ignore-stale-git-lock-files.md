---
section: fixed
---

- **Stale git lock files no longer block startup health checks.** Repository health checks ignore `*.lock` files under `refs/` so transient lock files left after an unclean stop stay untouched instead of pausing new work or triggering quarantine.

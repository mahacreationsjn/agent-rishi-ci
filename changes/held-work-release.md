---
section: fixed
---

- **One failure no longer stops other waiting work.** When Agent Rishi started work that had waited, for a budget, a model or earlier work, and one session failed (for example because the runner didn't answer in time), the server could stop. The failure is now logged, and the rest still starts.

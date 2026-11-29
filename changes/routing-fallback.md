---
section: added
---

- **Routing at a usage limit.** A usage limit is now kept for where it was met — a CLI's own sign-in or one connection — so routing passes only that choice over until it resets. The orchestrator and project managers with a routing list move to its next usable choice when they hit a limit, send the interrupted message again, and go back once the limit resets. Factory agents left to Auto follow the agent routing list, and wait with the reasons when no choice can be used.

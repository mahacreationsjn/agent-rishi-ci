---
section: fixed
---

- **Runner shutdown delta flushing:** Cancel pending `DeltaBatcher` timers on runner handover and ignore late `ENOENT` journal writes during shutdown when the runner home has already been removed.

---
section: added
---

- **Operation receipts and queue ordering for held work.** Runner commands now carry operation ids with an in-memory receipt log and `operation.status` reconciliation so lost replies or restarted runners never re-send uncertain messages or starts blindly ("Couldn't tell whether it ran"), and shared dispatch claims keep held starts, messages and compactions in order behind the budget enforcement switch (`budgets.enforce`, off until budgets that stop work are complete).

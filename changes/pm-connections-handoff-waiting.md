---
section: added
---

- **PM API connection selection & policy fallback.** Project managers can list permitted connection/model pairs via `list_model_choices` (`GET /api/projects/:id/model-choices`), pass `connectionId` and `model` directly in `start_session`, fall back to policy-allowed alternatives when unavailable, and queue work for automatic resume when no eligible model is ready.
- **Short-term low-token handoffs.** Added `build_handoff_brief` (`POST /api/projects/:id/handoff-brief`) and `start_session.handoff` to assemble a deterministic, zero-model-call 5-part brief (`What to do`, `Rules`, `Last verified`, `Done criteria`, `Evidence`) from persisted run state and report references with token-savings metrics.
- **Automation Test Run.** Added `POST /api/automations/:id/test-run`, `test_automation`, and a Test run card in Automations to simulate role, connection, model, permissions, and budget with a sample trigger and zero side effects.
- **Unified waiting view.** Added `GET /api/waiting`, `why_waiting`, and an Inbox waiting panel showing each paused run's last completed step, blocker, and clearing condition, grouping shared connection outages into one informational notice with automatic resume on recovery.

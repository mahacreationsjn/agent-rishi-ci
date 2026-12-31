---
section: fixed
---

- **Codex sessions no longer fail on an unavailable default model.** After starting a new Codex session with no model chosen, if the model Codex selects (from `~/.codex/config.toml`, a profile, or its own default) is missing from the account's `model/list`, Agent Rishi switches the session to the list's default model and shows a warning notice in the session. Custom model providers, chosen models, resumed threads, forks, API-key connections, and unreadable model lists keep their existing behavior, and `~/.codex/config.toml` is never modified.

---
section: fixed
---

- **Codex sessions no longer fail on an unavailable default model.** When starting a new Codex session with no model chosen, if the model configured in `~/.codex/config.toml` is missing from the account's `model/list`, Agent Rishi starts the thread on the list's default model and shows a warning notice in the session. Custom model providers, chosen models, resumed threads, forks, API-key connections, and unreadable model lists keep their existing behavior, and `~/.codex/config.toml` is never modified.

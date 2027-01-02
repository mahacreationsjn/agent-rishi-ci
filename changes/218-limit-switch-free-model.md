---
section: changed
---

- **Usage-limit switches may move to a free model on unknown-billing providers.** When a builder or reviewer hits its usage limit, a provider whose billing is `unknown` (such as OpenCode) is now eligible from a subscription when the exact model it would run (the agent role's model when the role is on that provider, else the provider's default) reports `cost: "free"`. The takeover starts on that exact model, re-checks right before start (falling back to the next eligible provider or waiting if the model disappears or stops being free), keeps `api`-billed providers refused even with a free model, preserves existing provider ordering and reviewer cross-provider preference, and names the model and that it is free on the item note and inbox notice.

---
section: fixed
---

- **Grok Build token usage.** Turns with Grok Build now record input, cached input, cache write, output, and reasoning tokens from its `_meta.usage` prompt result (keeping standard `usage` when present, summing across refusal follow-ups, and keeping usage reported on interrupted turns), so Usage and token budgets count them.

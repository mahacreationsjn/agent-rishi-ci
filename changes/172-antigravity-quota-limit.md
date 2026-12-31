---
section: fixed
---

- **Antigravity CLI quota limits are now recognized instead of looking like finished turns.** When Antigravity CLI ends a turn with its quota-reached notice (`⚠ Individual quota reached… Resets in …`), Agent Rishi fails the turn with `usage_limit` and the parsed reset time so automatic retries, provider routing and factory builders wait instead of continuing or reminding, while ignoring the same text when an agent quotes it in prose, code or files. Agent Rishi also reads Antigravity CLI's 5-hour and weekly quota windows from `agy usage --json` after each turn without using quota.

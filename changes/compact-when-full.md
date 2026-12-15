---
section: added
---

- **Long conversations are compacted before they fill up.** When a conversation takes 72% of the model's context, Agent Rishi compacts it before sending the next message, instead of leaving it to the agent CLI, which does it at its own limit and sometimes in the middle of work. It applies to the orchestrator and project managers too, where the provider can compact on demand. Switch it off under **Settings → General → Compact long conversations**.

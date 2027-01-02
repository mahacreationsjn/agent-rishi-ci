---
section: fixed
---

- **Antigravity quota notice split across chunks.** Detect the Antigravity CLI's quota notice when it streams across multiple `agent_message_chunk` updates, so the turn fails with `usage_limit` and its reset time instead of ending as completed.

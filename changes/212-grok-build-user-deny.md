---
section: fixed
---

- **Grok Build continues after denying a single call.** When you press Deny on one Grok Build permission request (such as a command in Supervised mode), Agent Rishi now sends a follow-up prompt so Grok Build finishes the rest of the turn without that call instead of ending the turn as interrupted; pressing Stop still interrupts with no follow-up. Other ACP agents keep their existing Deny behavior.

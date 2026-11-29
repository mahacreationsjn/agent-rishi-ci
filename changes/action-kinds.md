---
section: added
---

- **Actions only you approve.** You can declare what an MCP tool does — money, an outbound message, publishing, a deploy, using a secret, or deleting data (`settings.policy.toolKinds`). A call to a declared tool then asks you at every permission level, Full included, offers only Allow once or Deny, and can't be approved by a project manager or an earlier "allow for this session". Enforced for Claude Code sessions; while any are declared, providers that can't enforce them yet (Codex, OpenCode, Gemini CLI, Antigravity, Cursor) don't start sessions, turns or utility jobs, and routing passes them over.

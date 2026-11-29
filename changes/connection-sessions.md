---
section: added
---

- **Sessions on an API-key connection.** New session's "Run on" picks a verified connection and one of its models instead of a CLI's own sign-in. Anthropic keys run in Claude Code, OpenAI keys in Codex, Gemini keys in Gemini CLI, and xAI, Sarvam AI and local servers in OpenCode. Your own CLI sign-ins are left as they are. The key goes only to that session's CLI, is kept out of the agent's shell commands, and is hidden in everything the session records and in its errors. Forks stay on the connection. A session never quietly moves to your own sign-in: a picked connection that isn't ready stops the start and says why, and an outdated runner is refused.

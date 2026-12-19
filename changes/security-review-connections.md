---
section: security
---

- **A Claude connection doesn't run where the project's Claude settings would move its key.** A `.claude/settings.json` or `settings.local.json` that sets `ANTHROPIC_*` or `CLAUDE_CODE_USE_*` variables, or an `apiKeyHelper`, stops the session with the reason.
- **OpenCode's model list takes only providers and models from a project's config,** never its MCP servers or commands.

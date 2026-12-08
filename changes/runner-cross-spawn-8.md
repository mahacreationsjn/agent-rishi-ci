---
section: fixed
---

- **Runner MCP stdio `cross-spawn` 8 migration (#62).** Upgraded `@agent-rishi/runner` from `cross-spawn` 7.0.6 to `^8.0.0`, switched `McpStdioTransport` to the named `spawn` export with native types, and added Windows/spaced-path stdio tests.

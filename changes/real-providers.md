---
section: fixed
---

- **Long conversations on an API-key connection no longer get stuck on "Invalid request".** Agent Rishi now reads each model's context and answer limits from the provider and compacts in time. Choose **Check** on an existing connection in Settings once to get them.
- **Background subagents are followed to the end.** With OpenCode, a subagent working on after its turn showed as finished at once, its tokens were missing from the turn and from budgets, and what it asked for was refused without showing you. All of that now works as for other subagents.
- **Stop also ends subagents in the background,** with Claude Code and OpenCode: the button stays while one works on after the turn.
- **The orchestrator and project managers stop asking for the same status over and over,** which could fill their whole context while they waited.
- **The orchestrator hears the result of work a project manager started for it,** even when the project manager forgot to ask for that.
- **A model named without its provider is found** when only one fits.
- **Antigravity CLI 1.5.31:** Agent Rishi's own tools are recognised again instead of asking you each time, and paths on Windows are read correctly.
- **Empty messages no longer show** in a conversation.

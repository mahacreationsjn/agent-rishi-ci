---
section: added
---

- **Grok Build, formerly Cursor.** Agent Rishi finds and runs the `grok` command, and prefers it when the old Cursor CLI is installed too. Your Cursor settings and sessions carry over, and the old CLI keeps working. Sign in once with `grok login`; Agent Rishi uses that sign-in and never starts one itself. Its models, plan mode, tool servers and permission requests are supported, and a project's own allow rules and hooks are pointed out when a session starts.
  - Tested with the real Grok Build 2.0.31 on Windows and a free account: a bug fixed and its test run, a sign-in file refused, a conversation resumed. **Not tested with it yet:** pressing Deny on one of its requests, and longer work over many files. Both are tested with a stand-in only.

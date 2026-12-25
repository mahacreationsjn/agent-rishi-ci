---
section: security
---

- **Read-only sessions run only commands Agent Rishi fully understands.** The check used to look for what writes, and some commands could hide it behind quotes, escapes or unusual options, so a Read-only agent, a project manager or a planning agent could change files or run a program. It now reads each command exactly as its shell does and accepts only options it knows to be reading ones; anything else is refused with the reason. An agent may now and then be refused a harmless command and has to write it more plainly.
- **Checks in Read-only run only the tools you'd expect.** `npx @someone/eslint` no longer counts as ESLint, `tsc` needs `--noEmit`, and options that write reports or load other settings are refused.
- **Git inside agents ignores a bare repository hidden in a project.** Its settings could name a program that a plain `git status` would have run. To use a bare repository in a session, name it with `--git-dir`.

---
section: fixed
---

- **Recognise Windows npm shims and installer folders for CLI updates.** OpenCode and other npm-installed CLIs are recognised from their `.cmd`, `.ps1`, or shell shim by checking the neighbouring package's `package.json` for the exact expected name; Antigravity CLI (`%LOCALAPPDATA%\agy\bin`) and the other official Windows, macOS, and Linux standalone installer folders are recognised too. Report-only rows show both the file found and why it was left alone. One shared 10-minute deadline now covers the update command, checks, and optional rollback, and the server waits longer than the runner so it never clears progress mid-rollback.

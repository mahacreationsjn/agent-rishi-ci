---
section: fixed
---

- **The factory asks only what is yours to decide.** Issues it takes on by itself no longer leave a "Should I take this on?" in the inbox, and its pull requests no longer show as "Ready for review" before it has reviewed them: you hear once, when one is ready to merge.
- **A broken default branch is repaired by itself again.** The factory's own revert was stopped by the check for removed tests, because it takes the merged change's tests out with it. An exact revert now passes that check, and a revert an agent had to write waits for its reviewer's word.
- **A review of a pull request that moved on starts again at once.** A verdict that came just after a new push was refused and the work stood still for ten minutes, then lost one of its revise rounds.
- **An issue closes when its work merges.** An agent that rewrote its pull request's description could lose the "Fixes #n" it was opened with, and the issue stayed open: the factory puts it back.
- **Looking for workflows needs no approval.** Reading `.github/workflows/*.yml` in a repository without workflows counted as reading a secrets file, and the factory's agent waited half an hour for an answer.
- **A changelog line stops nothing.** When a project's CI asked for a line in the changelog and the spec had listed that file as untouched, the pull request went to a person as out of scope.
- **A temp folder named with `$$`** (`/tmp/check-$$`) is recognised as one, so a command that runs there asks nobody.
- **OpenCode on Windows asks about fewer ordinary commands.** Agent Rishi now learns from OpenCode which shell it runs commands in (Git Bash, PowerShell or cmd) and reads them by that shell's rules, instead of asking when any of the three might read a command as a risk.
- **PowerShell listings that filter Agent Rishi's folder out no longer ask.** `Get-ChildItem | Where-Object { $_.FullName -notmatch '\.agent-rishi' }` only reads; a write in the same block still asks.
- **A pull request that was rebased after its approval gets its second review again.** The review of the new head was refused as out of date, because the head asked about before was still on record, so the work waited or was reviewed over and over.
- **A spec that waits for you is in the inbox at once.** The request came only after the spec was written on the GitHub issue, so a slow GitHub delayed it, and one approved in the meantime could be asked about again.

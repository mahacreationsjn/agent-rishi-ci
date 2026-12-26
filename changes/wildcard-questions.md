---
section: fixed
---

- **Reading or searching ordinary files by a wildcard no longer asks.** At Auto, `cat conf/*.json` or `grep --include=*.yml` was taken for a read of a secrets file, since a file such as `credentials.json` has that ending too. Agent Rishi now looks at what is in the folder and asks only when a secrets file is among the files.

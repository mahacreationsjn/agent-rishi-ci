---
section: fixed
---

- **Sessions start in projects kept in WSL folders on Windows.** Git refused them ("dubious ownership") and the session failed with "is not a git repository". Git now works there for sessions, terminals and setup scripts, without changing your git configuration. When git refuses a folder for another reason, the error says which.

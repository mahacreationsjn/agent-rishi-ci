---
section: security
---

- **The desktop app checks a server before it signs in.** A saved sign-in or the install token goes only to a server that proves it has the same one. Switching servers quickly no longer mixes two up, and an SSH tunnel counts as open only once `ssh` says so.
- **Another computer's page gets less from the desktop app:** no clipboard reading, folder picker or native browser views, and the microphone only after you say yes for that server.
- **The app's browser holds pages to more limits:** only common file types are saved, a session has at most 50 tabs, and a link to another app is shown whole before you say yes.

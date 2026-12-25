---
section: security
---

- **The built-in browser no longer opens files (`file://`).** An agent could have read any of your files that way, Agent Rishi's own token included, without asking. Serve a folder on localhost to look at it.
- **The built-in browser holds a page to more limits.** Pages can't fill the disk with downloads or open windows without end, stopping a session also closes a browser that is still opening, a page's dialog no longer shows the last site's name, and agents see only the dev servers of their own folder.

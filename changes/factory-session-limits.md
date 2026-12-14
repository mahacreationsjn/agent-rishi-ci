---
section: changed
---

- **The factory no longer stops healthy work at fixed limits.** Every builder was stopped as stuck after 40 turns, 120 tool calls or 30 minutes of work (a reviewer after 15, 45 or 15), and nothing in the settings could change it. These limits are now off unless you set them, under **Session limits per item** in the factory settings. Retrying an item counts afresh, and finished work waiting to merge isn't thrown away.

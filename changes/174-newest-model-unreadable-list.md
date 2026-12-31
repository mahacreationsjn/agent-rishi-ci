---
section: fixed
---

- **Roles on Newest no longer start on an unapproved alias while the model list is unreadable or before billing is checked.** When a newer model is only offered or refused for a role and target, an empty or placeholder model list keeps the existing state: new sessions wait with the same reason, or start on the previous model when its own id was listed before. Models picked by hand are still honoured while the list can't be read. While the first setup check since start hasn't finished yet (so provider billing isn't known yet), a move to a newer model waits without applying, offering, or saving anything—new sessions start on the tracked model when it is still listed or wait with the reason otherwise—and roles are re-evaluated once the check completes. Providers whose completed check can't report billing (such as OpenCode) continue to follow model cost metadata.

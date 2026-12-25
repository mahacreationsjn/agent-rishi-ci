---
section: security
---

- **A stranger's issue, comment or pull request no longer starts work through an automation.** Automations on GitHub events start a session only for text by people you trust: your own account, the project's trusted authors, and people with write access. Other runs are skipped with that reason. The "Stale PR follow-up" template only works on pull requests that Agent Rishi itself opened, and a branch filter no longer matches a fork's branch of the same name.
- **A project manager can do less in turns you didn't start.** Without your own message it can't run an automation that is off, start teams or planning runs, message or take over sessions about a stranger's issue, add projects, raise permission levels, or repeat on GitHub what you asked to be remembered. Issues it writes in such turns wait for you, and its notes from them stay apart.
- **You approve the automation you see.** If an automation changed after you opened its page, switching it on or running it asks you to look again, and the inbox shows all it does when it changes a second time. Waiting runs of a changed automation are cancelled.
- **Automation files can't stall Agent Rishi.** Links, very large files and overlong settings in a project's automation folder are refused, and so are zip imports whose contents don't add up.

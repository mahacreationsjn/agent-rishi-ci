---
section: security
---

- **The agent sandbox holds more ground.** A sandboxed agent can no longer create a CLI's missing settings, hooks or rules, a `.git` that opens other folders, or git settings that Agent Rishi's own git would run outside the sandbox. Projects and credentials that appear while it runs stay hidden, and it has no capabilities left, also when started by root. A protected file that is a symlink now stops the session with a message.
- **Agent Rishi's git runs nothing an agent planted.** Checkpoints, status and diffs run no hooks and no file monitors and never enter repositories inside the worktree. In a project with the sandbox on, commits and pushes from Agent Rishi skip the repository's hooks.
- **Diffs, restores and rollbacks check the checkpoint.** If something in the repository moved a checkpoint, Agent Rishi refuses it instead of showing or restoring other code. Restoring never deletes through a symlink.
- **A diff shows text files that `.gitattributes` calls binary**, so an agent can't hide a change that way.
- **A pushed branch is always named in full**, and a GitHub token goes only to a git process that obeys none of the clone's settings.
- **`.agent-rishi/project.json` is read only as a plain file in the project**, up to 200 KB, and an error no longer quotes its content.

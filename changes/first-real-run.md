---
section: fixed
---

- **A project manager's agents run on the model it asked for.** When it named a model without its provider, the session started on the CLI's own default model and nobody was told. The model is now found, and the project manager is told which model a session started on, and why when it is another one.
- **The orchestrator gets the project manager's final result.** When a project manager answered a question by saying that work had started, the result it sent later was dropped, so the orchestrator never told you.
- **Titles and follow-ups work with an OpenCode model chosen in Settings.** They failed with "Model not found" because OpenCode was still loading its models.
- **The setup checklist says when WSL found the Windows OpenCode**, which can't be used from there, instead of asking you to sign in.
- **Project managers can cancel a wake-up by its short id.**

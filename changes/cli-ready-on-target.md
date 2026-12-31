---
section: fixed
---

- **Agents and automations in WSL and SSH projects start on a CLI that is ready there.** Agent Rishi chose the CLI from what this computer has, so when yours was missing on the target (WSL found only the Windows OpenCode, for example), every run failed. It now asks the target first and starts on another signed-in CLI that your settings allow, and the session says why. A CLI you name yourself is never swapped, and turning off "Switch provider automatically" in Settings → Providers turns this off too.

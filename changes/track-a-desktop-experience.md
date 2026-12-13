---
section: added
---

- **Desktop Top-Bar Quick Server Switcher, SSH Tunnel Manager & WSL/SSH Discovery (Track A, #77).** Added a Desktop header server switcher pill with live connection status, hardened `ssh -N -L` tunnel lifecycle management with immediate disconnect detection, Windows WSL2 distro discovery (`GET /api/execution/discover/wsl`), and SSH host-key fingerprint scanning with explicit confirmation (`POST /api/execution/discover/ssh-fingerprint`).

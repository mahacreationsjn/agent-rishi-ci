---
section: fixed
---

- **Linux zombie process detection, electron-builder `desktopName`, and cross-platform sandbox tests (#76).** Updated `isAlive()` on Linux to treat `Z`/`X` zombie states in `/proc/<pid>/stat` as exited, set `desktopName: "agent-rishi.desktop"` and `linux.syncDesktopName: true` for `electron-builder` 26.18.0, and made `workspace-sandbox-adversarial.test.ts` symlink escape checks cross-platform for Windows and Linux.

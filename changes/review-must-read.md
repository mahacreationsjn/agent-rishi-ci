---
section: fixed
---

- **An approval needs a reviewer that read the code.** When none of a reviewer's commands could start, its approval was still recorded, and with auto-merge on it could merge a change nobody had looked at. Such an approval is now refused, and a fresh reviewer takes over if it happens again.

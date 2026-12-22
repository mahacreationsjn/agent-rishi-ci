---
section: security
---

- **On macOS, the app no longer runs other programs' scripts.** Its binary could be started as Node.js, which let a program read the keys the app keeps in the keychain without macOS asking. The app now brings a separate Node.js for its own background work, and is about 40 MB larger to download.

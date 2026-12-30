---
section: fixed
---

- **A WSL project is added as what it is.** When git took more than ten seconds to answer, which a call into a WSL folder sometimes does, the folder was added as one without git or GitHub, or its GitHub remote was reported missing. Git now gets a minute, and if it still doesn't answer you are told to try again.

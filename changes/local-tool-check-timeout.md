---
section: fixed
---

- **The tool-call check waits longer for local models.** An OpenAI-compatible server now gets three minutes to answer, since a local model on a CPU may first have to load, which can take over a minute. Provider APIs still get one minute.

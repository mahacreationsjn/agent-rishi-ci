---
section: added
---

- **The tool-call check for connection models.** Each model of an API-key connection can be checked for whether it can run agents: one short request offers it a tool and asks it to call it, which costs a few tokens. It runs by itself the first time a session starts on a model, and from **Check** beside each model in Settings › Connections. A model that didn't pass can still be picked, with a warning in New session and in the session's model picker. A server that doesn't list its models is verified once one of its hand-entered models passes.

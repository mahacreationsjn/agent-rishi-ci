---
section: security
---

- **A sandboxed agent has its own temp folder and package caches.** It can no longer change what your other programs run from yours. The first install in each repository is slower, and files in `/tmp` aren't shared with it.
- **The browser no longer holds the install token.** Each browser gets a sign-in of its own, valid for 90 days. After this update, open Agent Rishi once from its launcher or the `agent-rishi` command.
- **Project managers start work on their own only for an issue you can trust.** In a turn you didn't start, a new session in a GitHub project must name a trusted issue; otherwise you are asked first.
- **Budgets with Stop on hold cloud models that have no price.** Add the price under Usage › Prices. Local models go on.
- **A video's cost is set aside before it is made**, and a session has at most 10 unfinished videos.
- **Enterprise: rules for connections must give their address.** Administrators add `baseUrl` to each `connection:<name>` rule, and to a provider's rule when its connections use another address. Until then such a rule matches nothing, and Settings › Models says which.
- **A Docker container that holds more than 20 GB is stopped.** Its files are kept, and the limit is in Settings › Execution targets › Docker.

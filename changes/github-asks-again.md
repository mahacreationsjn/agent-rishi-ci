---
section: fixed
---

- **One dropped connection to GitHub no longer fails a page or a tool.** A read that GitHub didn't answer is asked again once; a write never is. Whatever still fails behind the server is now in its log with the request and the cause.

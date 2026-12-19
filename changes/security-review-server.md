---
section: security
---

- **The data folder is only yours.** Agent Rishi's home folder is created, and kept, readable by you alone on Linux and macOS.
- **The browser is never given the install token on its command line.** `agent-rishi` opens a page of your own in its home folder that goes on to Agent Rishi.
- **The desktop app takes another computer's server only at an `https://` address.** A saved `http://` address of another computer can't be tested or opened until you change it.
- **A switched-off automation runs no higher than the project's default,** also when you approved a higher level before; switch it on again to approve what it does now.
- **Work waits for a runner to connect** before the tool kinds you declared are checked on it, so an older runner never takes it without them.
- **The factory is stricter about what it skips.** A docs-only change no longer counts `.txt` files outside a docs folder or unknown `.md` files at the root (they can steer an install or an agent), an audit is carried to a new head only for the same change, and a PM joining a session on an untrusted issue is refused like starting one.

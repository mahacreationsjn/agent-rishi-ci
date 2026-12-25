---
section: security
---

- **Another local server can no longer use your Agent Rishi sign-in.** Browsers send a cookie to every port of an address, so a dev server that an agent runs could have taken Agent Rishi's cookie and acted as you. The server now also asks for a key that only Agent Rishi's own page holds. After the update, open Agent Rishi once more from the app or with `agent-rishi`, and sign in again on phones and tablets.
- **Signing out also ends open connections.** Terminals and live views of a browser close when it signs out or its session runs out.

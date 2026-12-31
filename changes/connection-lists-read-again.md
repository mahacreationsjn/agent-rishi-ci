---
section: fixed
---

- **Long sessions on an API-key connection aren't refused with "Invalid request" any more.** A connection added before Agent Rishi knew what each model takes per request kept its old model list, so a long conversation asked for more than the model's window and the provider refused it. The list is now read again once a day, which costs no tokens.

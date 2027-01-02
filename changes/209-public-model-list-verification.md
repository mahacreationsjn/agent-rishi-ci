---
section: fixed
---

- **Connections whose model list doesn't check the key no longer show as Verified.** When checking a connection that has a key and gets a model list, Agent Rishi asks for the first page once more without the key (same address, no redirects, no key sent). If the server also answers without a key, or that second check fails, the connection keeps its models and stays **Key found, not verified**, asking you to check a model to test the key; a passing tool-call check verifies it, and both **Check now** and the daily model-list refresh keep it verified. When a tool-call check is refused (HTTP 401 or 403) and no model has passed with this key, the connection drops out of **Verified** and shows that the server refused the key.

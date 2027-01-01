---
section: fixed
---

- **Clearer error when a tool call swallows an argument into another text field.** When a required Agent Rishi MCP tool argument is missing because its `<parameter name="...">` markup (with or without a namespace prefix) ended up inside another text argument, the validation error now names both arguments and tells the model to end the first argument before it and send the missing one separately, without quoting the swallowed text or guessing values.

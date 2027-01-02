---
section: fixed
---

- **Grok Build allow-list warning with braces in patterns.** Inline `[permission]` rules in `.grok/config.toml` whose quoted `pattern` contains `}` (such as `awk '{print}'`, `find . -exec {} \;`, `xargs -I{}`, or `${VAR}`) are now parsed in a quote-aware way, so Agent Rishi warns about them regardless of key order and reports the full pattern text.

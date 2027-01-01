---
section: fixed
---

- **Fewer needless questions while agents write code.** An agent that wrote a source file with a small Python or Node script could be stopped with "Reads Agent Rishi's own home", because the file's own `import … from "../src/x.js"` or a `/** comment */` was taken for a path the script opens. Such text no longer asks. Paths the script itself opens, and credential files, ask as before.

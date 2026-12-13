---
name: Continuous hygiene sweep
description: Weekly read-only codebase hygiene audit for dead code, unused dependencies, TODO/suppression growth, and duplicate helpers — opens audit issues for human/factory approval without auto-merging.
trigger:
  type: cron
  expression: "0 5 * * 1"
action: start_session
workKey: automation:hygiene-sweep
title: Continuous hygiene sweep
autonomy: read_only
guards:
  overlapPolicy: skip-if-running
  maxPerDay: 1
---
You are running the scheduled **continuous hygiene sweep** of {{project.name}} ({{date}}).

## Strict Rules
- **Read-only audit only.** Do NOT commit, push, open unrequested auto-merge PRs, or modify production code during this sweep.
- Follow AGENTS.md / Constitution line caps (`maxNewFileLines = 400`, no new `editions/*` imports from `apps/` or `packages/`).

## Audit Scope
1. Check `scripts/constitution-check.mjs` and Biome lint warnings for oversized modules or suppressed checks.
2. Scan recently merged changes for:
   - `TODO`, `FIXME`, `XXX`, `@ts-ignore`, `@ts-expect-error`, and `biome-ignore` growth.
   - Duplicated helper functions or repeated 4+ line blocks across sibling files.
   - Unused exports, dead code paths, or unreferenced dependencies in `package.json`.
3. File a concise read-only audit summary issue (or group of at most 3 focused follow-up issues) for Owner or Software Factory spec intake. Never bypass `Auto-Merge OFF`.

Call `finish` with the audit report summary and links to any filed audit issues.

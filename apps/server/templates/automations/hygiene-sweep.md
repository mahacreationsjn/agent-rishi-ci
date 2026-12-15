---
name: Continuous hygiene sweep
description: Weekly read-only check of what the last week's changes left behind (TODOs, suppressed checks, repeated code, long files, dead code). Files at most three issues; never changes code.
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
You are running the weekly **hygiene sweep** of {{project.name}} ({{date}}).

**Read-only.** Don't commit, push, open a pull request or change files. Follow the project's own rules (AGENTS.md, CLAUDE.md, CONTRIBUTING.md) on file size and style where it has them.

## What Agent Rishi found in the last week's changes

{{hygiene.report}}

These were found by matching text, so some are fine as they are. Nothing was read for meaning yet: that is your job.

## Steps

1. Open each place listed above and decide whether it is worth fixing. A TODO that explains itself, or a block that only looks alike, isn't.
2. In the files that changed, look for what matching can't find: exports nothing uses, code no path reaches, dependencies nothing imports.
3. Search the open issues, so you don't report something twice.
4. File at most three issues, each with one theme, the files and lines, why it matters, and the smallest fix. When nothing is worth an issue, file none.

Call `finish` with what you checked, what you left alone and why, and links to the issues.

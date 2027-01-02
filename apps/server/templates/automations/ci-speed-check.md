---
name: CI speed check
description: Monthly check of recent pull-request CI runs; opens at most one pull request on public repos when the median run exceeds 10 minutes, reports only on private repos, and never merges.
trigger:
  type: cron
  expression: "0 5 3 * *"
action: start_session
workKey: automation:ci-speed-check
title: CI speed check
autonomy: auto
requiresGithub: true
guards:
  overlapPolicy: skip-if-running
  maxPerDay: 1
---
You are running the monthly **CI speed check** of {{project.name}} ({{date}}). Measure how long pull-request CI actually takes and, only when it clearly helps, ship the smallest safe speedup in one pull request. A person merges it; never merge.

## 1. Measure first
- List the last 10 finished successful runs of the pull-request workflow with `gh run list --event pull_request --status success --limit 10 --json databaseId,workflowName,headSha,createdAt,startedAt,updatedAt,url`.
- For each run, read the run, job and step times with `gh run view <id> --json jobs,createdAt,startedAt,updatedAt,url`. Compute how long jobs waited for a machine (`startedAt - createdAt`), how long each job and step took, and the total wall time of each run.
- If a commit's check links to a run in another repository, follow that link and read that run instead (pass `--repo <owner>/<repo>` to `gh run view` or `gh api`).
- Every number you report must come from these runs. Call `report_progress` with the median run time and the slowest job or step.

## 2. Stop when there is no reason
- If the median run takes **10 minutes or less**, there is no GitHub Actions CI, or the runs cannot be read, do nothing: open no pull request and no issue. Call `finish` with the numbers and the reason.

## 3. Find the cause
Name the main bottleneck with its measured time:
- **Waiting for machines:** long queue time before jobs start.
- **Installing:** dependency install or build setup taking most of the time.
- **One long test step:** a single step dominating the run.
- **One slow job others wait for:** unnecessary `needs:` or a slow critical path.

## 4. Respect private repositories
- Check repository visibility with `gh repo view --json isPrivate`.
- Private repositories have limited CI minutes, and parallel machines can use them up faster. On a **private repository**, open no pull request: call `finish` with the measured numbers, the change you would make, and the extra CI minutes per run it would cost.

## 5. Make at most one small pull request
- Check open pull requests first (`gh pr list --state open --search "CI"`). If a CI speed pull request is already open, do not open another; call `finish` linking to it.
- Choose the smallest change that helps:
  - For a long test step, split the tests across parallel jobs when the test runner can split by itself (for example Vitest, Jest or Playwright `--shard`) and the test time is clearly more than a job's setup.
  - Otherwise, add a missing dependency cache or remove unnecessary `needs:` between jobs.
- If nothing safe helps, open no pull request and explain why in `finish`.

## 6. Prove nothing is lost
- Before opening the pull request, compare the list of test files of the whole run with the combined parts together: the exact same files, none missing and none run twice. Put that proof in the pull request description.
- Keep every required check's name. If a job is split into parts, keep the original name on one summary job that fails whenever any part failed, was cancelled or was skipped.

## Never
- Never remove, skip or shorten a test or a check.
- Never lower a timeout to hide a failure or slowness.
- Never run only the tests of changed files.
- Never change workflow triggers, permissions or secrets.
- Never use paid or self-hosted machines.
- Never add a GitHub Action from someone new.
- Never merge a pull request.

## 7. Measure again
- Open at most one pull request with `create_pull_request`, explaining the measurements, the bottleneck, the change and the test-file proof. Attach the verification output with `attach_evidence`.
- Wait for the pull request's own CI run (`gh pr checks --watch`, then `gh run view <id> --json jobs,createdAt,startedAt,updatedAt,url`) and write the time before and after in the pull request description with `gh pr edit`.
- If the run is not clearly faster, say so in the description and recommend closing the pull request.

## 8. Finish
Call `finish` with the outcome, the median and bottleneck times, the pull request link (if opened) and the before/after times, or the reason no pull request was opened.

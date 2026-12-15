# Golden task evals

A change to a prompt, a model or the memory can make agents better or worse at their work, and only running them on real work shows which. The golden tasks are that work: real changes from this repository's history, each given to an agent at the commit before it and graded by checks. This is a tool for developing Agent Rishi; it isn't part of the app.

## The dataset

`evals/golden-tasks/dataset.json` (validated by `GoldenTaskDataset`). Each task has:

- `baseCommit`: where the agent starts.
- `referenceCommit`: the commit that did the work.
- `prompt`: what the agent is asked, and `targetFiles`, where the work is.
- `gradingChecks`: `file_exists`, `symbol_check` (`path::text`: the file holds the text), `vitest` (a test file), `typecheck` (a folder with a `tsconfig.json`) or `lint` (a path for Biome).

**The tests are hidden.** A `vitest` check runs the test file as the reference commit has it, written into the snapshot only after the agent finished, over anything the agent wrote there. The agent never sees it and can't grade its own work, so its prompt has to name what the test imports (files and exported names). `symbol_check` only matches text; use it where the change has no test, and add a `typecheck` beside it.

A task's checks have to tell the two commits apart: at the base commit at least one fails, at the reference commit all pass. `pnpm eval:golden --check` checks that for every task, without a model and at no cost. Run it after editing the dataset.

A task needs work a check can tell apart on Linux and Windows alike. A change that only makes a test pass on one platform can't be graded on the other, so the dataset has none (an earlier symlink-test task was dropped for that).

## Running it

```
pnpm eval:golden --provider opencode --model <model> [--effort <level>] [--tasks gt-01-…,gt-02-…]
```

For each task the command:

1. Makes a **snapshot** of the base commit in a temp folder: its files alone, as a new repository of one commit, so the agent can't read the answer from later history. Then `pnpm install --frozen-lockfile --prefer-offline` in it (`--no-install` skips it; command checks then fail).
2. Starts a server and runner of its own (a temp data folder; the agent CLIs' own sign-ins), adds the snapshot as a project and starts one agent session in it: the task's prompt as the first message, at the **Full** permission level, in the snapshot itself (`repo_root`). No utility-model jobs run, so only the agent's own spending is counted.
3. Waits until the session is idle. A session that stops to ask something, fails or takes longer than `--timeout` minutes (default 45) is stopped, and the task fails: nobody is there to answer.
4. Runs Agent Rishi's static quality checks on what the agent changed, then puts the hidden tests in place and runs the task's checks.

A task passes when the session finished and every check passed. The report (`evals/golden-tasks/results/<variant>-<date>.json`, or `--out`) has every task's result with its tokens, cost (the provider's figure, else priced from the price table), time and quality findings, and their totals. `--baseline <earlier report>` compares with an earlier run; the command then exits 1 when the pass rate dropped.

`--provider fake` runs the whole loop with the scripted Fake agent, for free: its sessions only answer, so every task with a working dataset fails.

## Costs

Every task is a real agent session on the chosen model. Run a few tasks (`--tasks`) first, and keep reports you want to compare with: the dataset holds no figures of its own.

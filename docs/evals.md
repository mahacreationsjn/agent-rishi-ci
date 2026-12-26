# Golden task evals

A change to a prompt, a model or the memory can make agents better or worse at their work, and only running them on real work shows which. The golden tasks are that work: real changes from this repository's history, each given to an agent at the commit before it and graded by checks, and a few open-ended requests. This is a tool for developing Agent Rishi; it isn't part of the app.

## The dataset

`evals/golden-tasks/dataset.json` (validated by `GoldenTaskDataset`). Each task has:

- `baseCommit`: where the agent starts.
- `referenceCommit`: the commit that did the work.
- `prompt`: what the agent is asked, and `targetFiles`, where the work is.
- `gradingChecks`: `file_exists`, `symbol_check` (`path::text`: the file holds the text), `vitest` (a test file), `typecheck` (a folder with a `tsconfig.json`) or `lint` (a path for Biome).

**The tests are hidden.** A `vitest` check runs the test file as the reference commit has it, written into the snapshot only after the agent finished, over anything the agent wrote there. The agent never sees it and can't grade its own work, so its prompt has to say everything the test looks for: files, exported names, options, texts and test ids. `symbol_check` only matches text; use it where the change has no test, and add a `typecheck` beside it.

A task's checks have to tell the two commits apart: at the base commit at least one fails, at the reference commit all pass. `pnpm eval:golden --check` checks that for every task, and that its prompt names what its hidden tests import, without a model and at no cost. Run it after editing the dataset.

A task needs work a check can tell apart on Linux and Windows alike. A change that only makes a test pass on one platform can't be graded on the other, so the dataset has none (an earlier symlink-test task was dropped for that). A task whose tests look for far more than a prompt can reasonably say doesn't work either: four were dropped for that on 2026-12-16, after a first run in which no agent could have passed.

**Open tasks.** The tasks `open-…` leave the size of the work to the agent, as people's requests do, and have room for more than was asked. They are written for the evals: the answer and the hidden tests are in `evals/golden-tasks/open/`, and their base commit is older than those files. Their tests look only for what the prompt asks or anyone would expect of it. One is a bug report that names a symptom, in a function that several places share.

## Running it

```
pnpm eval:golden --provider opencode --model <model> [--effort <level>] [--tasks gt-01-…,gt-02-…]
```

For each task the command:

1. Makes a **snapshot** of the base commit in a temp folder: its files alone, as a new repository of one commit, so the agent can't read the answer from later history. Then `pnpm install --frozen-lockfile --prefer-offline` in it (`--no-install` skips it; command checks then fail).
2. Starts a server and runner of its own (a temp data folder; the agent CLIs' own sign-ins), adds the snapshot as a project and starts one agent session in it: the task's prompt as the first message, at the **Full** permission level, in the snapshot itself (`repo_root`). No utility-model jobs run, so only the agent's own spending is counted.
3. Waits until the session is idle. Nobody is there to answer what it asks: an approval is refused, a question is given back for the agent to decide, and it goes on. A session that fails or takes longer than `--timeout` minutes (default 45) is stopped, and the task fails.
4. Runs Agent Rishi's static quality checks on what the agent changed, then puts the hidden tests in place and runs the task's checks.

A task passes when the session finished and every check passed. The report (`evals/golden-tasks/results/<variant>-<date>.json`, or `--out`) has every task's result with its tokens, cost (the provider's figure, else priced from the price table), time and quality findings, and their totals. `--baseline <earlier report>` compares with an earlier run; the command then exits 1 when the pass rate dropped.

`--provider fake` runs the whole loop with the scripted Fake agent, for free: its sessions only answer, so every task with a working dataset fails.

## The memory's gate

```
pnpm eval:golden --provider <id> --model <model> --memory --max-cost <usd> [--repeat <n>] [--tasks …]
```

Agents' work uses the memory only once the user turns that on (`memory.inAgentWork`, DESIGN §8.5). This measures whether it should be on by default: each task is done once without and once with a memory, in snapshots of their own, and graded as above.

- **The memory** is `evals/golden-tasks/memory.json` (`GoldenMemory`): sentences such as a user has remembered, or builders suggest and the user approves. They must be true of the repository and must not hold a task's answer: a test refuses the names and files its checks look for, and whoever adds one makes sure it doesn't say how to do a task. Some have nothing to do with any task, as in a real memory.
- **What the agent gets** is picked and worded by the code that does it for a factory builder's brief, and follows the task's prompt. The request to pass on what it learned isn't part of it, nor are lessons, which go into briefs without the memory too.
- **Order.** The run without the memory goes first for one task, the one with it for the next, since the second can read what the first left in the provider's prompt cache.
- **`--repeat`** does every task that often both ways. One run of a task says little: agents differ from run to run.
- **`--max-cost`** is required. Once that much is spent, no more tasks are started, so the total can pass it by what one task costs both ways. A run whose cost isn't known (no price for the model, or it broke off) stops it too. The report is written after every task.

The memory passes when it did everything asked, at least one task passed with it, no fewer passed than without it, and a passed task cost no more. The command then exits 0.

### Results

**2026-12-16: no clear gain, so `memory.inAgentWork` stays off by default.** Claude Haiku 5.5, the 7 tasks, planned 3 times both ways. No measurement finished: three were started and each stopped at a run whose cost wasn't known, all three on a machine short of memory (below). They did 44 runs for about $1.34. The gate itself therefore never passed. This is what the 19 pairs show in which both runs finished with a known cost:

| | Without | With |
|---|---|---|
| Passed | 17 of 19 | 18 of 19 |
| Cost per passed task | $0.0359 | $0.0296 |

- **Passed:** the difference is one run of `gt-03`. `gt-11` failed both ways in its one pair, because its prompt left out two things its hidden test needs; it says them now, and hasn't been run since.
- **Cost:** pair by pair the memory's run cost 0.93 times the other, with a 95% interval of about 0.81 to 1.07, and was cheaper in 11 of 19. Nearly all of the gain is one pair of `gt-09` ($0.1121 without, $0.0343 with): without that pair it is 0.99 (0.94 to 1.05).
- **Why that isn't a pass:** these totals alone would meet the gate's rule (no fewer passed, no dearer). But nothing finished, and both differences hang on one run each. The default needs a gain that doesn't.
- **What it can't show:** the pairs come from three broken-off measurements, so later tasks have fewer of them, and a small gain or loss would stay hidden. It is one model, on tasks whose prompts say nearly all there is to know, which leaves a memory little to add. It says nothing about the memory in conversations.

## The factory's engineering guidance

```
pnpm eval:golden --provider <id> --model <model> --guidance --max-cost <usd> [--repeat <n>] [--seed <n>] [--workers <n>] [--tasks …]
```

The factory's prompts can carry guidance for its agents: understand first (the files, every caller of what changes, the dependencies, the data and the edge cases), fix the root cause, then make the smallest complete change, without cutting validation, error handling, security, data integrity, accessibility, compatibility or tests. The text and its switch (`COMPREHENSION_FIRST`) are in `apps/server/src/services/factory/prompts-work.ts`; `prompts.ts` puts it in the Analyze step, the builder's rules and the reviewer's brief. This measures whether to switch it on.

- **The two ways** get the task and the rules a factory's builder works by; the only difference is the builder's guidance. Model, effort and base commit are the same.
- **The order** is random (`--seed` makes it again), shuffled within each round of `--repeat`. Every run has a snapshot of its own.
- **`--max-cost`** is never passed: a run starts only when half as much again as the dearest so far still fits. A run whose cost isn't known counts as such a dear one.
- **It goes on where it stopped** when `--out` holds the same measurement: runs that are there aren't done again.
- **Measured apart:** lines of the app's code and of tests, cost, input and output tokens, time, the task's checks, packages added, and the project's own tests that the change broke. For the last, the tests in the changed packages that reach a changed file run after grading; one counts when it fails twice with the change and passes without it.

**When to switch it on** was decided before the first run (`summarizeGuidance`): all runs were done; no fewer passed, no more broke the project's tests or added a package, and tests aren't surely fewer; and code or cost is surely less (the whole 95% interval) without the other being surely more. Otherwise the prompts stay as they are.

**What it can't show:** the Analyze step and the reviewer, since each task is one builder session; and other models than the one it ran on.

## The machine

Each snapshot with its dependencies goes into the temp folder. Where that folder is kept in memory, as `/tmp` is in many Linux set-ups (WSL's too), an agent's type check can then run the machine out of it: set `TMPDIR` to a folder on the disk first, on the disk of pnpm's store, so installs link files instead of copying them. Agents also check the whole repository, with as many processes as there are processors: with less than about 1.5 GB for each, start the command under `taskset -c 0,1` (Linux), which its agents inherit. Run nothing else heavy beside it. On 8 GB with the swap already full that wasn't enough either: a type check still got stuck and its run timed out, so use a machine with more memory for a whole measurement.

## Costs

Every task is a real agent session on the chosen model. Run a few tasks (`--tasks`) first, and keep reports you want to compare with: the dataset holds no figures of its own.

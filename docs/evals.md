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
- **It waits out a usage limit.** A run that the provider broke off (a usage limit, an API that failed) says nothing about the agent: it is done again after the reset, and what it cost still counts toward the limit.
- **Don't start it with `pnpm -s`:** agents inherit the setting, and pnpm then hides from them what their own checks say.
- **Measured apart:** lines of the app's code and of tests, cost, input and output tokens, time, the task's checks, packages added, and the project's own tests that the change broke. For the last, the tests in the changed packages that reach a changed file run after grading; one counts when it fails twice with the change and passes without it.

**When to switch it on** was decided before the first run (`summarizeGuidance`): all runs were done; no fewer passed, no more broke the project's tests or added a package, and tests aren't surely fewer; and code or cost is surely less (the whole 95% interval) without the other being surely more. Otherwise the prompts stay as they are.

**What it can't show:** the Analyze step and the reviewer, since each task is one builder session; and other models than the one it ran on.

### Results

**2026-12-27: no gain, so `COMPREHENSION_FIRST` stays off.** Claude Haiku 5.5, all 10 tasks, 3 times both ways, seed 20261226: 60 of 60 runs, $3.18.

| | Current rules | With the guidance |
|---|---|---|
| Passed every check | 28 of 30 | 26 of 30 |
| Passed where the other failed | 3 | 1 |
| Broke the project's own tests | 0 | 0 |
| Dependencies added | 0 | 0 |

The change is the geometric mean of the task-by-task ratios, so it differs from what the two means give.

| Mean per run | Current rules | With the guidance | Change | 95% interval |
|---|---|---|---|---|
| Production lines added | 91.3 | 83.1 | −6% | −12% to +0% |
| Production lines changed | 104.2 | 94.4 | −6% | −13% to +2% |
| Test lines added | 56.2 | 70.0 | +8% | −16% to +40% |
| Cost (USD) | 0.0407 | 0.0651 | +41% | +16% to +75% |
| Input tokens | 1,529,409 | 1,928,567 | +29% | +10% to +48% |
| Output tokens | 15,422 | 19,453 | +24% | +9% to +39% |
| Time (s) | 371 | 430 | +35% | −16% to +113% |

Each cell: current rules / with the guidance.

| Task | Passed | Production lines added | Test lines added | Cost (USD) | Time (s) |
|---|---|---|---|---|---|
| `gt-01-ssh-known-hosts-acl` | 3/3 / 3/3 | 24.3 / 20.7 | 52.7 / 39.0 | 0.0257 / 0.0286 | 100 / 459 |
| `gt-02-zombie-process-alive` | 2/3 / 3/3 | 33.3 / 29.3 | 16.3 / 27.0 | 0.0326 / 0.0386 | 232 / 333 |
| `gt-03-f11-usage-settings-typecheck` | 3/3 / 2/3 | 4.3 / 4.7 | 15.0 / 8.7 | 0.0819 / 0.0651 | 613 / 178 |
| `gt-04-v101-runner-shutdown` | 3/3 / 3/3 | 9.3 / 10.0 | 11.7 / 11.3 | 0.0187 / 0.0266 | 68 / 193 |
| `gt-06-track-b-zen-sarvam-billing` | 3/3 / 2/3 | 88.7 / 77.0 | 75.7 / 87.3 | 0.0453 / 0.1091 | 226 / 467 |
| `gt-09-bwrap-allowlist-security` | 3/3 / 3/3 | 233.0 / 202.7 | 90.7 / 203.0 | 0.0768 / 0.2089 | 274 / 711 |
| `gt-11-m3-test-integrity-guard` | 3/3 / 3/3 | 287.0 / 276.7 | 213.0 / 218.0 | 0.0433 / 0.0681 | 439 / 439 |
| `open-01-filter-sessions` | 3/3 / 3/3 | 95.0 / 73.7 | 15.0 / 25.7 | 0.0271 / 0.0325 | 469 / 569 |
| `open-02-save-sessions-csv` | 2/3 / 1/3 | 132.0 / 130.0 | 61.3 / 73.7 | 0.0343 / 0.0473 | 588 / 443 |
| `open-03-odd-durations` | 3/3 / 3/3 | 6.0 / 6.7 | 11.0 / 6.0 | 0.0217 / 0.0264 | 697 / 507 |

- **By the rule:** it fails on two counts. Fewer runs passed, and neither less code nor a lower cost is sure, while the cost is surely higher.
- **Passed:** four against two failures is too few to say the guidance makes agents worse. Why each failed (the first three were found afterwards, by building the agent's work again from its record):

  | Run | Way | Task | Why |
  |---|---|---|---|
  | 8 | guidance | `open-02` | Type errors in the test the agent wrote |
  | 12 | guidance | `gt-06` | Looked for the provider `sarvam` only; the hidden test's report has `sarvam-ai`, a key the prompt doesn't give |
  | 19 | guidance | `gt-03` | Fixed one of the type errors and left the other 13 in `apps/server` as beyond the task, which asks for them |
  | 53 | guidance | `open-02` | Type errors in the test the agent wrote |
  | 43 | current | `open-02` | Type errors in the test the agent wrote |
  | 45 | current | `gt-02` | Left out `desktopName` in `apps/desktop/package.json` |

- **A fault of the measurement:** it was started with `pnpm -s`, and the agents inherited that: `pnpm typecheck` printed nothing in their shells, also when it failed. The agents of runs 8, 43 and 53 took that for a pass. It was the same both ways. Without those three failures it is 28 against 29, and the answer is the same, because of the cost. What it did to the cost isn't known.
- **Cost** is the clear result: with the guidance a task cost more in 9 of 10 tasks. Agents read more before they edit, which is what it asks. Part of the rise is a step in the price: above 100,000 tokens of prompt this model costs five times as much, and guided agents passed that more often. At the price below it their tokens would still cost about 22% more.
- **Code:** about 6% less, which may be chance. Tests were not surely fewer or more.
- **Runs that don't count:** nine more were done and thrown away, for $0.41: seven at the start, while errors in the measuring were being fixed, and two (both with the guidance, one passed and one failed) in which the system ended processes for want of memory. Seven others were broken off when the measurement stopped; the report doesn't hold their cost, about $0.25 by their token records. Everything together cost about $3.84.
- **Changed on the way:** from run 40 on the measurement stops each agent once its task is done; before that, finished agents stayed and used up the machine's memory. The prompts, the tasks and the grading were the same throughout. Times vary with what else the machine was doing, and play no part in the rule.

## The reviewer's proof of each rule

The factory's reviewer can be asked to prove each rule instead of judging the whole (`REVIEW_PROOF` in `apps/server/src/services/factory/prompts-work.ts`, [software-factory.md](software-factory.md#reviews-that-prove-each-rule)): how each criterion and spec rule was checked, a second look at risky changes, and the pull request's comments in its brief. It is off until a measurement shows it finds more defects without more false alarms.

**The cases** are `evals/review-brief/cases.json`: real pull requests of this repository, each with the commit under review, the commit its work started from and the defects found in it. They are #159 (first and second version), #164, #168 (first version) and two pull requests with no known defect (#175, #176). A defect a review reports in the last two counts as a false alarm until a person has looked at it. A test keeps the file well formed.

**What to compare** is the old brief (`reviewerPrompt` with `proof` off) and the new one (on), each run once per case by the same model in a worktree at the case's head, with the pull request's comments left out of both, because the defects of these cases are named in those comments. Record for each brief: the defects found (a review's summary or verdict names the defect in its own words), the false alarms (a reported defect that isn't one), tokens and time. Run it only when a person starts it, within a budget they set, and repeat each case a few times: one run says little.

**The rule for the default.** The new brief becomes the default only if it finds more defects without more false alarms. The numbers go in here.

### Results

Not measured yet. The cases and the switch are in place; nobody has run the comparison, and no runner for it exists beyond the cases file. The owner decided on 2027-01-01 not to run it now, so `REVIEW_PROOF` stays off.

## The machine

Each snapshot with its dependencies goes into the temp folder. Where that folder is kept in memory, as `/tmp` is in many Linux set-ups (WSL's too), an agent's type check can then run the machine out of it: set `TMPDIR` to a folder on the disk first, on the disk of pnpm's store, so installs link files instead of copying them. Agents also check the whole repository, with as many processes as there are processors: with less than about 1.5 GB for each, start the command under `taskset -c 0,1` (Linux), which its agents inherit. Run nothing else heavy beside it. On 8 GB with the swap already full that wasn't enough either: a type check still got stuck and its run timed out, so use a machine with more memory for a whole measurement.

## Costs

Every task is a real agent session on the chosen model. Run a few tasks (`--tasks`) first, and keep reports you want to compare with: the dataset holds no figures of its own.

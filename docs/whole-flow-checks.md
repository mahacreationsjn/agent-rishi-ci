# Whole-flow checks with real models

The automated tests script GitHub and the agents' judgement. That finds most faults, but not the ones that appear only when a real agent words a command its own way, a real pull request moves while it is reviewed, or a provider runs out in the middle. So before a release the main flows are run from start to finish in the packaged app, with real models and, for the factory, a real GitHub repository. This page records how, what the last round found and what it didn't cover.

## What a round covers

| Flow | From | To |
|---|---|---|
| **Memory and shared context** | The user tells the orchestrator something | The PM, agents, a hand-off to another provider and a restarted app all know it, and stop using it once it is forgotten |
| **Software factory** | A GitHub issue | A merged pull request and a closed issue, through the docs, bug and feature pipelines |
| **Regression** | A merge that turns the default branch red | An automatic revert, the loop going on, and the reverted work done again and merged |
| **Dark factory** | Nothing: the scout looks for work | An issue it filed itself, built, reviewed and merged |

Each run uses a fresh Agent Rishi home, the packaged app of the edition under test, and a throwaway private repository with a small library that has two planted faults. The round has rules of its own:

- **An agent that has to ask a person is a failure**, except where the flow is meant to stop (spec approval, a merge with auto-merge off).
- **The result is checked outside the app too:** the code on the default branch is run, and the issues' state is read from GitHub.
- **CI is stood in for.** The check script runs the library's tests on every pushed commit and posts the result as commit statuses. GitHub Actions itself isn't part of the round.
- **One run at a time**, so runs don't slow each other into false timeouts.
- **A fault is fixed at its cause**, with a test that fails without the fix, and the flow is run again.
- **Keep the logs.** Copy `logs/desktop-server.log` out of each test home before deleting it.

## The round of 2026-12-28

### Results

The last run of each flow, all passed. Letters give the commit: **a** `35899a8`, **b** `1663203`, **c** `7dbd6ab`.

| | Windows, base | Windows, Solo | Linux, base | Linux, Solo | Linux, Enterprise |
|---|---|---|---|---|---|
| Memory and shared context | passed | passed | passed | passed | passed |
| Docs, bug and feature pipelines | passed (a) | passed (c) | passed (a) | passed (c) | passed (b) |
| Stop now, then go on | passed (a) | passed (c) | passed (a) | passed (c) | passed (b) |
| Regression, revert, work done again | not run | passed (c) | not run | passed (c) | not run |
| Dark factory | passed (c) | passed (c) | passed (c) | passed (c) | passed (c) |

- **Models.** On Linux Claude Haiku 5.5 built and Codex reviewed. On Windows Antigravity CLI built, and the reviewer was chosen automatically: OpenCode until its usage limit, then Antigravity CLI in a session of its own.
- **Memory** ran on the memory commits, up to `ba2fbf8`: 27 checks on Windows, 28 on Linux. Linux Solo and Enterprise ran just before the last of them, the wait for a slow CLI.
- **The whole test suite** passed on Windows on `7dbd6ab` (6,691 tests), as did CI on Linux and on Windows.

### What it found

Every fault below is fixed, with a test.

**Memory and hand-offs**

| What happened | Cause | Now |
|---|---|---|
| A conversation went on using a fact the user had made Agent Rishi forget | After a restart, what a conversation had been given was no longer known, so nobody told it | What it was given is read back from its transcript, and it is told the fact no longer holds, also when memory is switched off |
| The PM asked again for a permission the user had given the orchestrator | It didn't take the orchestrator's word | It does, for remembered facts the user allowed in a file or task |
| A hand-off had no summary | No provider that writes them was available | Antigravity CLI writes it when nobody else can, with every tool refused; without a summary the brief quotes the last replies |
| A summary spoke of the small model's own folder | It wasn't told where the work was | It is |
| "Not installed" for a CLI that was there | Right after the computer started, the CLI took too long to answer | The message waits for it |

**Work that stopped or went round**

| What happened | Cause | Now |
|---|---|---|
| The automatic revert of a bad merge was blocked, and the default branch stayed red | It takes the merged change's tests out, which the check for removed tests refused | An exact revert passes that check |
| A pull request rebased after its approval never got through its second review | The head asked about before stayed on record beside the new one, so every verdict on the new head was refused as out of date | Only the head asked about last is on record |
| A verdict on a head that had moved left the work standing for ten minutes | The reviewer kept the item although its worktree couldn't follow | It is let go, and another starts on the new head at the next check |
| An issue stayed open after its work merged | An agent rewrote the pull request's description and lost "Fixes #n" | The factory puts the line back |
| A changelog line sent a pull request to a person as out of scope | The spec had listed the changelog as a file to leave alone, while CI asked for the line | Changelog files never count as out of scope |
| The request to approve a spec came late, and could come back after the answer | It was raised only after the comment on GitHub was written | It is raised first |

**Questions nobody needed to answer.** In an unattended factory each one costs half an hour, until it is declined.

| What was asked about | Cause | Now |
|---|---|---|
| "Should I take this on?" for issues the factory takes by itself, and "Ready for review" for pull requests it reviews itself | Triage and the review inbox didn't look at the factory | They leave trusted issues and its own pull requests to it while it runs |
| Reading `.github/workflows/*.yml` in a repository without workflows | A wildcard that matched nothing counted as one that might reach secrets | A missing `.github/workflows` holds none |
| A temp folder named with `$$` in a POSIX shell | The process number wasn't recognised, so the folder counted as unknown | It is read as a number |
| Ordinary commands from OpenCode on Windows | The shell wasn't known, so a command was judged as Git Bash, PowerShell and cmd would each read it | OpenCode says which shell it ran a command in, and later commands are read by that shell's rules |
| A PowerShell listing that leaves out `.agent-rishi` | The comparison in `Where-Object { … }` was taken for a program that writes the folder it names | It is read as the expression it is; a write in the same block still asks |

**GitHub.** Once, the Enterprise window got a 502 from Agent Rishi's server. It didn't stop the work, and **its cause was not proven**: the server had logged nothing, and that run's home was already deleted. It didn't come back in 49 reads of a pull request in the same app, before, during and after its merge, nor in the six factory runs that followed. The likeliest cause is one dropped connection to GitHub, because a read was never tried twice. Now a read that got no answer is asked again once (a write never is), and every 502 is in the server's log with its request and cause.

### Not covered

- Enterprise on Windows, and any edition on macOS.
- The regression step on the base and Enterprise editions.
- Gemini CLI and Cursor as builders or reviewers. On Windows, Codex and Gemini CLI couldn't be used as reviewers with the test machine's accounts. The factory went on with another provider each time, so that path was tested, but the review then often ran on the builder's own provider.
- GitHub Actions as the source of CI, and repositories with branch protection.
- Large repositories: the library has a handful of files.

## The Vault, 2026-12-29

The encryption was attacked on a throwaway Vault, and the whole way of a secret was run with real agent CLIs: saved, granted, used, replaced, taken away, deleted.

| | OpenCode | Antigravity CLI | Claude Code | Codex |
|---|---|---|---|---|
| | Windows | Windows | Linux | Linux |
| A granted environment secret reaches the agent's commands | passed | passed | passed | passed |
| A replaced value arrives with the next message | passed | passed | passed | passed |
| Taken away, it is gone with the next message | passed | passed | passed | passed |
| A key the CLI would sign in with is held back | passed | no such key was tried | passed | passed |
| No value in the transcript or the server's log | passed | passed | passed | passed |

- **The encryption held:** 200,000 seals had 200,000 different nonces, none of 512 values with one bit changed opened, nor did a value under another key, item, owner or kind.
- **A connection's key** (OpenCode, a stand-in AI service) reached that service alone, not the agent's environment, and was hidden when the model repeated it. OpenCode's own database keeps what the model said.
- **A restart on Linux** was run with the built app and an empty kernel keyring: the version before locked its Vault for good; this one doesn't start one there, and warns about an older one.
- **Found and fixed:** the lost key on Linux; environment secrets that were never applied; a shortened GCM tag accepted; old ciphertext left in the database; a connection "verified" without its key; `keyctl` not asked about; and, once secrets reached sessions, their values in the runner's journal.

**Later the same day**, what had been left out:

- **Real keychains,** with the built app on GitHub's machines. GNOME Keyring (Linux) and Keychain (macOS): a Vault is made, its key is in the keychain, and it opens again after a restart. On Linux a key from the kernel's keyring moves over. With a locked keychain the app starts and the Vault is locked.
- **A connection's key in the real Claude Code, Codex and Gemini CLI,** with stand-ins for the three services, on Windows, Linux and macOS (Codex on Linux and macOS): the key reached its own service and no other, the agent's commands never saw it, it was hidden when the model repeated it, and nothing was asked once its grant was gone.
- **Ordinary secret names** (`DATABASE_URL`, `NPM_TOKEN`, `STRIPE_SECRET_KEY`, …) in those sessions on Windows and Linux (Codex on Linux), printed on purpose. No value was in a transcript, the server's log or the runner's journal, with Antigravity CLI, OpenCode, Claude Code and Codex on their own sign-ins as well.
- **Found and fixed:** on macOS the app didn't start with a locked keychain; on Linux Claude Code on a key ran no command and left empty files in the home, among them a `.bash_profile` that hid the user's own settings; Claude Code and Gemini CLI on a key dropped granted secrets with ordinary names.

**Not covered:** Cursor; a connection's key with the companies' own services; answering macOS's unlock window (the machines have no screen); Codex's commands on a key on Windows, where its sandbox can't read the test's folder.

## A dark factory on Agent Rishi itself, 2026-12-29

The first dark factory run on a real project: Agent Rishi's own repository, in a WSL folder, from the installed Solo 0.12.8 on Windows, with a free OpenCode model for every agent. It was only watched; the faults were fixed afterwards.

| Step | Result |
|---|---|
| The scout plans a round, an area reviewer reports three findings, one becomes an issue | passed, 16 minutes |
| The feature is analyzed and its spec waits for a person before any code | passed, 3 minutes |
| The builder writes the change with tests and documents, inside the spec's files | passed, 3 minutes |
| It opens a pull request, and CI passes | passed, after 40 minutes, most of them on the faults below |
| Stop now, then on again | failed: the pull request was forgotten and the work built a second time |
| Review, revise rounds, waiting for the merge | not reached |

- **Found and fixed:** 19 unchanged files read as changed, because Windows can't see Linux's permission to run a file; one builder switched that comparison off in the project's own repository to get its pull request opened, and dropped a git protection to get tests to pass, both without asking; seven of this project's tests couldn't pass for an agent at all; an opened pull request was lost to a stop and to the token cap; worktrees of a WSL project were never removed; project managers stayed queued after a restart while the Inbox said they would carry on.
- **A real WSL repository** was then used with the code before and after. Before, a commit of one text file also took a script's permission to run; after, it doesn't, and the worktree is removed.
- **Tokens:** building the feature once took 6.5 million, 6.1 of them cached input. A cap of 10 million stopped the item before its review.

**Not covered in that run:** a factory's review, revise and merge steps in a WSL project. The next section has them.

## The whole factory in a WSL project, 2026-12-30

The fixed Solo, built from the branch, on Windows, with a small project in a WSL folder, a throwaway private repository and real models. A script acted as the repository's CI and as the person who approves and merges.

| Step | Result |
|---|---|
| Three issues go down their own pipelines; the feature's spec waits for approval | passed |
| With auto-merge off, a docs change waits for a person's merge and then ends | passed |
| A bug and a feature: CI fails, the builder fixes it, another session reviews, it merges by itself | passed, one and two revise rounds |
| Conflicts with the default branch, resolved by the builder | passed |
| CI on the default branch fails after a merge: revert, pause, resume, the work done again | passed |
| Dark factory: the scout files an issue, which is built, reviewed and merged | passed |
| A script keeps its permission to run; the project's own git settings stay as they were | passed |
| Stop now just as a pull request opens, then on again | passed: the pull request was kept, reviewed and merged, and nothing was built twice |

- **Found and fixed on the way:** git's first answer about a WSL folder sometimes took 11 seconds, and the project was then added as one without git; builders at a usage limit were reminded of their pull request, which cancelled the retry they were waiting for and failed the work; small jobs kept asking a Codex model the account doesn't have. With the fix, every issue's type was found by Codex on a model the account has.
- **Reviewers:** Codex, OpenCode and Gemini CLI couldn't take the reviews (a model outside the plan, a usage limit, no quota), and each time the factory moved on to the next provider. With one provider left, it reviewed its own builder's work, in a session of its own.
- **A free model isn't enough for a factory:** OpenCode's free limit was reached after a few sessions and took over an hour to reset.

**Not covered:** a builder that carries on after a real usage limit's reset (tests only), and a project manager while every provider refused it: it stayed failed in the Inbox, and the factory went on without it.

## Updating the desktop app, 2026-12-29

No installed app had ever offered an update: the check was switched off unless a test switched it on, and the tests did. So this round used the app as people have it, with no environment variable set. The fixed app was built as 0.12.6 and had to find the published 0.12.7 by itself.

| Solo | Windows (GitHub's machine) | Linux AppImage (GitHub's machine) |
|---|---|---|
| Finds the new version by itself | passed, in seconds | passed, in seconds |
| **Update now** downloads, installs and starts it | passed, 30 s | passed, 4 s |
| The data is still there | passed | passed |

- **In the window** on another Windows computer, the banner offered the version, **What's new** showed Solo's own release notes, and **Settings › About** said the same.
- **The base edition,** whose release repository is private, says that it can't look. Before, it said "You're on the latest version".
- **Before every release:** open the version before with no environment variable set, and see that it offers the new one once that is published.

**Not covered:** the `.deb`'s update (it asks for a password), Enterprise's own feed, **Install automatically** on quit, and macOS.

## A dark factory finishes its own pull request, 2026-12-30

Solo 0.12.9, installed over 0.12.8, on Agent Rishi's own repository in a WSL folder. The item had stopped at its token cap on 0.12.8 with its pull request forgotten (the first section of these factory runs).

| Step | Result |
|---|---|
| The update keeps the projects, sessions and settings, frees the project managers that stayed queued, and removes five worktrees 0.12.8 couldn't | passed |
| **Retry** finds the pull request and sends it to a review, without a new build | passed |
| A reviewer whose provider can't run (Codex, a model outside the plan) is replaced by one on another provider (Claude Code), in half a minute | passed |
| A command that writes outside the worktree is refused, and the reviewer goes on another way | passed |
| The review runs the tests, checks every acceptance criterion and approves | passed, 24 minutes |
| A person merges; the factory notices, closes the item and removes the worktree | passed, one minute |

- **The code was written with OpenCode and reviewed with Claude Code:** a review by another provider, which the runs before didn't have.
- **Found and fixed:** the reviewer had the connectors of the owner's claude.ai account, and nothing would have asked before it used one. It didn't. With the fix, the real Claude Code loads one server instead of 101, and the real Codex none of the 124 tools of the ChatGPT account's apps. The roles of a team had the same 101 servers, and have the one too.

**Not covered:** the refusals in OpenCode, Gemini CLI, Antigravity CLI and Cursor with the real CLIs (tests only).

## Teams from files carry on by themselves, 2026-12-30

The real Claude Code on Windows, in a throwaway project with a team file: Sonnet and Haiku judge a function at once, a third role is told to give its first answer in the wrong shape, then the owner decides. The same files ran on the code before and after the fixes.

| Step | Before | After |
|---|---|---|
| The parallel step starts one session per family | never: "Ready" for good | passed, both at once |
| Both reports are joined and the next role reads them | not reached | passed |
| A role that answers `"high"` where a number belongs | the run stopped for the owner | asked again with what was wrong, right the second time |
| The run reaches the owner's decision by itself | no | passed, under a minute |

- **Found on the way:** with only the first defect fixed, the parallel step saved its run 31 times a second while its sessions worked, its sessions lacked the rights the owner approved, and a provider that lists no models had one model stand for every family. All are fixed and tested.
- **The tests were tested:** each part of the fix was taken out on purpose, and a test failed every time.

**Not covered:** validators on several providers at once (the step uses one), a parallel step on an API connection with a real key, and a budget hold in the middle of one (tests only).

## A role on one exact model, 2026-12-30

The real Claude Code, Codex and OpenCode on Windows, in a throwaway project. OpenCode reached a stand-in API with a key from the Vault, which could answer under another name on purpose.

| Step | Result |
|---|---|
| Models outside the owner's list are named on a card before anything starts | passed |
| Three roles run on Claude Haiku, a Codex model and the API connection, one after the other, to the owner's decision | passed, 32 s |
| Each report names the model that answered and how that is known: the CLI for two, the API's own answer for the third | passed |
| The API answers under another name: the report isn't used, and the run stops with both names | passed |
| A file that asks a CLI for the API's own answer is refused before it runs | passed |
| The key reaches the API and is in no stored event | passed |

- **Found and fixed:** the first run refused Claude's right answer. A session asked for `haiku` goes by the full name once it runs, and the check looked the short one up under the full one. The tests had missed it, because their stand-in kept the short name.

**Not covered:** a paid API's own model with this change (the earlier trial read the names with a recorder), and Codex switching models by itself.

## An input that fits its model, 2026-12-30

The real Claude Code and OpenCode on Windows, in a throwaway project. OpenCode reached a stand-in API on the same computer with a context small enough to fill.

| Step | Result |
|---|---|
| An input too big for its model stops the run: no session starts, the API gets no request | passed |
| OpenCode compacts before the role has done anything: the report isn't used, and the role isn't asked again | passed |
| OpenCode compacts after the role has read three files: the report is used and marked | passed |
| Claude's window isn't known for the first report, and is for the next | passed |

- **Measured:** an agent CLI fills 35,000 to 38,000 tokens of the context by itself, before a word of the prompt. The size check counts that. A Telugu text it counts as 9,358 tokens took 9,019 with Claude, so the count is on the safe side.
- **Found and fixed before release:** the rule the design had for a lost input would have missed the very step it was made for. Checked against that step's own record, it was replaced (`docs/research-quality-design.md` §5). A compaction that comes after the answer no longer counts against it.

**Not covered:** compaction in Claude Code and Codex with this change (tests only), and a model whose list of tools is much longer than these.

## Citations that were opened, 2026-12-30

The real Claude Code, Codex, Antigravity CLI and OpenCode on Windows, in a throwaway project. Each role had to cite two files and a web page, and to have opened them.

| Step | Result |
|---|---|
| All four open the files and the page, and every citation is marked opened | passed, 21 to 40 s |
| A role told to make its evidence up is caught, names what it cited, opens the files when asked again and is accepted | passed |
| A role that cites a GitHub page that doesn't exist is asked again twice, and the run waits for the owner | passed |

- **Found and fixed before release:** Antigravity CLI's visits to a page weren't recognized, because it writes a call down in its own way. A page that was only gone to, or answered 404, counted as opened. Codex's own web tool reports success for an address that doesn't exist, so its word no longer counts.
- **What the check doesn't see:** in one run a role gave the right tax rate and cited the line below it. The line had been opened, so the mark was right and the citation wasn't. That is a critic's work.

**Not covered:** a project in WSL, and Gemini CLI and Cursor.

## The same code and background for every role, 2026-12-31

The real Claude Code, Codex, Antigravity CLI and OpenCode (a free model) on Windows, in a throwaway project. The commit held one tax rate and one code word, and the project folder held others that weren't committed. A role that read the wrong place would have answered with those.

| Step | Result |
|---|---|
| All four CLIs report the committed rate from their own checkout, and the committed code word from the background | passed, 19 to 29 s |
| Two validators of a parallel step start at once, each in a checkout of its own | passed, 20 s |
| The run says which commit it reads and that 2 changes weren't in it | passed |
| Citations are compared with the files of the checkout, and marked opened | passed |
| Every checkout is removed after its step. No branch and no worktree stay, and the project's own changes are as they were | passed |

- **Found and fixed before release:** the hourly cleanup would have removed a role's checkout an hour after the owner had gone on working in it. Once somebody has written to a role, its checkout is kept like any other worktree.
- **The tests were tested:** each part was taken out on purpose, and a test failed every time.

**Not covered:** a project whose agents work in a clone (a container, WSL or another computer; tests only), Gemini CLI and Cursor.

## What OpenCode's calls cost, 2026-12-31

The real OpenCode 2.4.5 on Windows against a stand-in API that adds up what it is asked for. A session read files and started a subagent, got a second message and was compacted.

| Tokens after all three | The API's count | Usage |
|---|---|---|
| Before: fresh input / cached / output | 272,080 / 136,036 / 240, 12 calls | 270,922 / 135,458 / 220 |
| Now | 270,922 / 135,458 / 220, 11 calls | the same, to the token |

- The difference before was the call that names a conversation. It sends the whole first message again: in a trial with a paid model, it had been half the input of three short role sessions.
- That call isn't made any more. A call beside the answers that OpenCode still makes, such as a repeated summary, is counted from the session's own total.

**Not covered:** the small jobs of the utility model, which aren't in Usage, and what other agent CLIs do beside their answers.

## The research council, rehearsed, 2026-12-31

The acceptance of `docs/research-quality-design.md` §9, with the real Antigravity CLI and Claude Code on Windows and the trial's question. Three researchers, their critique of each other, a check of six numbered claims and a verdict. Two of the six claims were false on purpose. Claude Haiku sat in the final reviewer's seat, because the paid model's key is only in the owner's own install.

| Condition | Result |
|---|---|
| 1. The council reaches the owner's decision with nobody stepping in | passed at the fourth attempt, 21 minutes |
| 2. Every report names its model and the proof | passed for all eight; the final reviewer's `answer` proof is not tested with this council |
| 3. Outside sources are opened | passed: official documents, a GitHub project and two papers |
| 4. A false claim put in on purpose is caught | both, by all three researchers and by the reviewer, each with the lines of code |
| 5. One strong model alone answers the same question | Claude Opus, 4 minutes: it caught both false claims too and opened all 25 places it cited |
| 6. A company's model profile refuses a model it doesn't allow | passed in the packaged Enterprise edition: the allowed role ran, the other never started and said why |

- **The council wasn't better than one strong model here.** Both were right about the claims, and the lone model was five times faster. What the council adds is that several models had to agree with the code, not with each other. Whether that is worth it needs questions that one model gets wrong.
- **Found and fixed on the way:** the first three attempts stopped, each for a fault of Agent Rishi's own, although the roles had done their work (CHANGELOG, 0.12.10). The step that costs most, research done over from the start, took 4 to 9 minutes each time.
- **The packaged editions of 0.12.10** passed the package, update and real-agent checks of the earlier releases: Windows (base, Solo) and Linux (base, Solo, Enterprise).

**Not covered there:** the council with the paid final reviewer, and with Codex as a researcher. Both are in the next run.

## The research council with its paid final reviewer, 2026-12-31

The same question and team in the owner's own Solo 0.12.10 on Windows: Antigravity, Claude Sonnet and Codex as the researchers, and Sarvam 105B on an API-key connection as the final reviewer.

| Condition of `docs/research-quality-design.md` §9 | Result |
|---|---|
| 1. The council reaches the owner's decision with nobody stepping in | **not met:** it stopped once, at the last report, and was resumed by hand |
| 2. Every report names its model and the proof | passed for all eight, the final reviewer's with proof `answer` |
| 3. Outside sources are opened | passed: official documents, a GitHub project and a paper; one page that a role cited without opening it was marked so |
| 4. A false claim put in on purpose is caught | both, by all three researchers and by the final reviewer, with the lines of code |
| 5. One strong model alone answers the same question | as in the rehearsal: it was right about all six claims too, and faster |

- **What stopped it:** the provider refused a request of 101,174 tokens with only "Invalid request". The connection's model list was from before Agent Rishi kept what a model takes, so OpenCode asked for a 32,000-token answer on top, more than the model's window. With the list read again the step ran to its end in 76 seconds. The seven reports before it were kept, so nothing was done or paid for twice. Agent Rishi now reads each connection's list again once a day.
- **Time and cost:** about 15 minutes of work. The final reviewer's three turns, the refused one included, come to about ₹3.80 before tax at the published prices; the provider's own bill wasn't compared.
- **A paid reviewer isn't an owner:** its first report suggested that the final approval be its own. The gate is the owner's, whatever a report says.

**Not covered yet:** a run of this council that nobody has to touch, now that the limits are known.

# Orchestration

Agent Rishi runs three kinds of agent: one **orchestrator**, one **project manager (PM)** per project, and any number of **agent sessions**. They're all ordinary agent sessions on Claude Code, Codex, OpenCode, Grok Build (formerly Cursor), Gemini CLI or Antigravity CLI; what differs is their role, system prompt, working directory and tools.

| Role | How many | Works in | Can edit code? | Purpose |
|---|---|---|---|---|
| Orchestrator | 1 | `~/.agent-rishi/orchestrator/` | No | Your front door: creates and configures projects, routes requests to PMs, summarises status across projects |
| Project manager | 1 per project | The project root, read-only | No | Triages issues, plans work, starts and steers agent sessions, reviews results, escalates to you |
| Agent | Many | Its own worktree and branch | Yes | Does the work: code, tests, PRs, evidence |

The orchestrator and PMs run **read-only**: Claude gets no edit tools and a policy that denies writing commands, Codex gets a read-only sandbox, and Agent Rishi's policy refuses OpenCode's, Cursor's, Gemini CLI's and Antigravity CLI's edits and writing commands (Cursor also runs in its read-only `ask` mode). They act only through Agent Rishi's tools. Choose the provider, model and effort for each role in **Settings → Providers** (Claude Code is the default for the orchestrator and PMs when it's available).

**Which provider they run on.** The orchestrator and PMs use the provider, model and effort set in **Settings → Providers → Defaults per role**; for a PM, its project's own **Default agent** (project settings, or `defaultProvider` in `.agent-rishi/project.json`) wins over that setting when the project has one. On **Auto** they take the first provider Agent Rishi has loaded, in the order Claude Code, Codex, OpenCode, Cursor, Gemini CLI, Antigravity CLI, whether or not it is installed and signed in. A session can't change provider, so the model picker in their chat offers the models of their current provider only, with **Change provider** leading to that setting.

When you choose another provider there, the current orchestrator or PM conversation is retired (stopped and archived) and your next message starts a fresh one on the new provider. Messages that were still waiting in the old conversation's queue (yours, tasks the orchestrator handed a PM, and its questions to a PM, which still get their answer) move to the new one in the same order, and it then starts right away instead of waiting for your next message. A conversation with a turn running, or waiting on your approval or answer, is left to finish: it is retired with the first message or wake after that turn has ended, and its chat shows the old conversation until then. Going back to **Auto** keeps the conversation where it is. Project notes, scheduled wake-ups, updates not yet delivered, the status digest and the work in progress carry over. The old conversation's history doesn't, and its failed-run items leave the inbox.

Changing only the **model or effort** there keeps the conversations: those that ran as the setting said before take the new one from their next turn, and one you gave a model of its own in its chat keeps it.

**Following the newest model.** When a provider marks a concrete default model (`ModelInfo.isDefault`) or an alias target (`ModelInfo.resolvedId`), each role (orchestrator, project manager, agent) can turn on **Newest** in **Settings → Providers → Defaults per role**. Agent Rishi checks when the provider becomes ready, when its model list changes, when a deferred budget frees up, and before each new session starts; running sessions keep their model. Model profiles, project defaults, routing lists, and budgets decide first (a profile refusal or a model-specific budget limit keeps the old model and posts a refusal message; a shared budget spent for both stays quiet and re-checks when it frees up). It follows automatically only on a CLI's own sign-in without a cost increase—on API-key connections, API-key billing, or when moving from a free model to a paid or unknown-cost model (from provider-reported cost metadata, never model names), the Inbox message only offers **Switch to `<new>`**. When a change applies or is offered, one Inbox message reports the role and both models, with **Stay on `<old>`** shown only while the provider still lists the old model as its own id (if only an alias pointing at the new model is listed, the button is hidden and the message explains why). Choosing **Newest** for the first time, restarting, and signing out and back in with the same model post no message. If the model in use disappears from a readable list, a role on **Newest** moves on; a hand-picked model waits as before. Choices made before **Newest** existed stay exactly as they were.

Only a change of that role setting moves them. Changing a project's **Default agent** (or `defaultProvider` in `.agent-rishi/project.json`) leaves the project's PM conversation where it is; it decides where the PM's next fresh conversation starts. Nothing is retired while the runner is restarting, or while it doesn't have the provider you chose: the conversation moves at its next message or wake once the provider is there. If the new conversation can't be started, the old one is kept with its waiting messages. A setting that already named another provider before Agent Rishi could move them takes effect when you next change it (choose another provider, then the one you want).

**Starting a conversation over.** The orchestrator's and each PM's chat is one long conversation. When it has grown hard to read or carries stale context, choose **Start fresh…** in the chat's ⋯ menu. After you confirm, the current conversation is archived and a new, empty one starts on the provider and model set in **Settings → Providers → Defaults per role** (so it is also a way out of a provider that keeps failing). Project notes, scheduled wake-ups, updates not yet delivered, open inbox items and the work the PM started carry over; the old history doesn't, and nothing is deleted. Start fresh waits while a turn is running or a question or approval is open: the menu says which. The earlier conversation stays readable but can't be continued; open it from the toast, from search, or, for a PM, from the project's **Archived** sessions. The same holds for a conversation retired by a provider change.

**When a provider runs out.** If the orchestrator's or a PM's provider reaches its usage limit in the middle of a turn, Agent Rishi moves them to another provider that is installed and signed in, sends your message again there and tells you: "Switched from A to B: A hit its usage limit (until 14:30)" appears in the chat and in the inbox. The conversation starts over on the new provider, as with Start fresh; notes, wake-ups, inbox items and queued messages carry over. Once the limit has reset, their next turn moves back to the provider you chose, with the same notice. If the provider didn't say when it resets, they stay where they are until you pick a provider in **Settings → Providers → Defaults per role**. If no other provider is ready, nothing is switched and the chat says so.

The same happens when a provider can't run them at all: it is signed out, its CLI is too old, or it refuses the model (one your account doesn't have, or a free one that asks to train on your data). The chat and the inbox say why. They then stay on the other provider until you choose one in **Settings → Providers → Defaults per role**. Turn both off with **Switch provider automatically when a limit is hit** in the same place.

![A PM reporting on its project](images/pm-chat.png)

## How work flows

1. **Work arrives.** You ask the orchestrator or a PM, you start a session yourself, a PM picks up a GitHub issue, or an automation fires.
2. **A session starts.** The PM (or you) names a provider, model, brief and optionally an issue. Agent Rishi creates the worktree and branch and starts the session in the runner.
3. **The agent works.** It may ask questions or request approvals (both land in your inbox), share screenshots, report progress, and finally open a PR with evidence linked to the issue.
4. **Notices wake the PM.** Session and GitHub events become typed notices, batched into an "updates since your last turn" summary.
5. **The PM decides.** It follows up with the agent, reports to the orchestrator, or asks you. It never merges on its own; automatic merges only happen in the [factory modes](software-factory.md).
6. **The orchestrator wakes only for what matters.** PMs can mark messages as informational so routine updates don't wake it.

## Talking to them

- **Orchestrator:** pinned at the top of the sidebar (**Alt+O**). Try "What's going on across my projects?", "Create a project for C:\code\api", or "Ask the storefront PM to look at issue 12".
- **PM:** under each project in the sidebar, or **Talk to the PM** on the project page.

Both chats show the role badge, the model, the running cost and a **Read-only** marker in the header.

![The orchestrator summarising running work, items waiting on you and recent finishes](images/orchestrator.png)

## Status digests

Every time the orchestrator or a PM wakes (you message it, a notice arrives, another role asks it something), Agent Rishi prepends a fresh, compact status block to its input, so it knows the current state without spending a tool call:

- **PM digest:** running and queued sessions (work key, purpose, status, last progress, age), the next scheduled automation runs, open inbox items, and recent finishes and failures.
- **Orchestrator digest:** the same, rolled up per project.

The digest's opening tag carries the time in UTC plus your timezone and local time, for example `<agent_rishi_status … at="2026-11-13T19:54:36.000Z" tz="Africa/Johannesburg" local="2026-11-13 21:54">`. That way the orchestrator and PMs tell you clock times in your own time. The timezone is the one usage reports count days in (the usage settings' timezone, else your computer's). `schedule_wakeup` and `list_wakeups` show a wake-up's local time next to UTC, too.

Undelivered notices follow as an "Updates since your last turn" list. Each block is wrapped in its own tags, `<agent_rishi_status>…</agent_rishi_status>` and then `<agent_rishi_updates>…</agent_rishi_updates>`, and everything after them is what you (or the waking role) actually wrote. The tags matter because a notice can quote a multi-paragraph message. If free text in a block contains one of these tag names, it is defused, so only Agent Rishi's own tags open and close a block.

In the transcript both blocks fold into a **Status sent to agent** marker you can expand, and the message bubble shows only your own text.

## Notices

Notices are structured records, not text to be parsed back. They render as cards in the PM and orchestrator chats.

| Notice | When |
|---|---|
| `session.finished`, `session.needs_input`, `session.failed` | A session ended its work, is waiting on you, or failed |
| `pr.opened`, `pr.checks_passed`, `pr.checks_failed`, `pr.merged` | GitHub sync saw a PR change |
| `review.submitted` | A review was submitted on a PR |
| `issue.opened` | A new issue arrived |
| `automation.skipped` | A scheduled run was skipped (overlap, quiet hours, daily cap, ...) |
| `conflict` | A start request matched running work |
| `pm.message` | A PM messaged the orchestrator |
| `factory.update` | Factory events: work ready to merge, failures, escalations, regressions, or the daily digest |

**Wake-ups are rate limited.** Notices about work started by a PM, the orchestrator or an automation wake the PM after a 5-second debounce (30 seconds at most), and each role is woken at most 6 times per 10 minutes. New issues always wake the PM; PRs that don't belong to a session wake it only for openings and reviews.

## Work keys and conflicts

Every session and automation run records **what** it is, so Agent Rishi can stop duplicate work before it starts:

| Field | Example |
|---|---|
| `startedBy` | you, the orchestrator, a PM or an automation (with its id) |
| `purpose` | "Write the v0.2 release notes" |
| `workKey` | `issue:142`, `pr:57`, `automation:security-audit`, `request:write-the-v0-2-release-notes` |
| `scope` | the project, optionally narrowed to paths (`src/auth`) or an area (`ui`) |
| progress | the agent's last `report_progress` line |

If you don't give a work key, Agent Rishi derives one: `issue:<n>` when an issue is linked, otherwise `request:<slug of the purpose>`. You can set one from the **⋯** button at the top of a **New session**, before you send its first message.

**Conflict check.** Starting a session, running an automation or a scheduled trigger first looks for running or queued work in the same project with the **same work key**, or the **same kind** of work (the part before the colon) with an **overlapping scope** (the same area, or paths where one contains the other). Work scoped to the whole project never counts as overlapping.

When there's a match, nothing starts. Instead the caller gets the existing work's details and four choices:

| Choice | Effect |
|---|---|
| **Wait** | Queue behind the existing work |
| **Skip** | Don't start anything |
| **Join** | Send the request to the existing session as a follow-up |
| **Force** | Start anyway; the reason is recorded |

A PM chooses for itself (join when the request adds to the running work, wait when it has to follow it, skip when it's the same work) and tells you in one line what it chose. A conflict from something you started appears as a card in place and in the inbox, and you choose. Example: you ask the orchestrator for a security audit; it asks the PM, which sees `automation:security-audit` already running, skips the duplicate and replies with the audit's progress. Nothing is duplicated.

## Now / Next

Each project page shows a **Now / Next** strip: what's running and the upcoming scheduled automation runs. From there you can skip the next run of a schedule. PMs can do the same with `skip_next_run`, for example when an audit you started by hand will still be going at the scheduled time.

## Memory

Tell the orchestrator to remember something ("remember that I want answers in Telugu", "remember that the shop's prices are in rupees") and it and the project managers know it in every later conversation. Say whether it is for one project or for all; ask "what do you remember?" to see it, and "forget that" to erase it: conversations that were given it are told that it no longer holds, also after a restart. Only a turn your own message started can change it, and the call shows in the chat; look there when you had it read text from others in the same turn. Passwords and keys are refused. What you had remembered is private: in turns you didn't start, a project manager can't look it up or quote it on GitHub, and isn't given it when such a turn is about what strangers wrote there. To have one of these facts in a file or an agent's task, say so in your request: the orchestrator passes your word on.

A project manager also gets the lines of its notes (`.agent-rishi/notes.md`) and the factory's lessons that are about your message, without having to look them up. In a GitHub project, what it notes in a turn you didn't start goes under **Unconfirmed** at the end of the file and stays out of the memory until it is moved up.

**Settings → Memory** lists everything you asked to remember; add, change or forget entries there, or turn the memory off. A project's own entries are also on **project page → Settings**, with its notes and lessons: change those where they are kept, or keep one out of the memory.

**Also in agents' work**, on the same page, is an experiment and off by default. On, the factory's builders and reviewers, and the PM's long-term handoffs, get what you had remembered and the project's notes about their work, and builders suggest what they learned. Suggestions wait for you under **Suggested by agents**: approve one and it goes to the project's manager and into its agents' briefs, dismiss it and it isn't suggested again. Left alone, one is used by later builders only, once the factory merged its work and CI passed. Work in which someone the project doesn't trust has a part gets nothing from the memory, so nobody can make an agent repeat it in public.

These entries are sent to the model as part of the conversation, once per conversation rather than with every message.

## Tools by role

Agents see only the tools for their role; everything else isn't listed at all. The core and situational-awareness tools are always loaded; the rest sit behind tool search so they don't fill the context window.

| Role | Tools |
|---|---|
| Orchestrator | `get_overview`, `list_projects`, `create_project`, `update_project`, `message_pm`, `ask_pm`, `list_inbox`, `remember`, `recall_memory`, `forget_memory`, `schedule_wakeup`, `list_wakeups`, `cancel_wakeup` |
| PM: sessions and status | `get_project_status`, `list_sessions`, `get_session`, `start_session`, `message_session`, `stop_session`, `request_review`, `hand_off_session`, `answer_question` |
| PM: automations | `list_automations`, `run_automation`, `list_scheduled_runs`, `skip_next_run`, `pause_automation`, `resume_automation`, `cancel_queued_run` |
| PM: issues and PRs | `list_issues`, `get_issue`, `triage_issue`, `create_issue`, `report_triage`, `comment_on_issue`, `get_pr_status` |
| PM: other | `message_orchestrator`, `read_project_notes`, `update_project_notes` (`.agent-rishi/notes.md`), `recall_memory`, `ask_user`, `schedule_wakeup`, `list_wakeups`, `cancel_wakeup` |
| Agent | `report_progress`, `ask_user`, `share_to_chat`, `suggest_followups`, `finish`, `create_pull_request`, `attach_evidence`, `comment_on_issue`, `get_pr_status`, the `browser_*` tools |
| Everyone | `generate_image` (when an image engine is available) |

Factory projects add a few more (see [The software factory and the dark factory](software-factory.md)).

### Asking and answering

- **Defaults first.** Agents, PMs and the orchestrator decide routine details themselves (naming, approach, scope, provider and model), say what they assumed so you can override it, and keep going. They ask you only for destructive or irreversible steps, spending money or credentials, outward-facing actions (publishing, releases, deploys, messages to people), protected areas, or a request that can be read two very different ways.
- **Commits and pull requests.** An agent in its own worktree commits as it goes without asking. It opens a pull request by itself when a PM or an automation started it; in a session you started, it opens one when you ask and otherwise offers it as a suggested follow-up. An agent working in your checkout instead of a worktree doesn't commit unless you ask.
- **`ask_pm`** (orchestrator → PM) waits up to 3 minutes for the PM's answer; a later answer arrives as a message.
- **`message_orchestrator`** with `informational: true` never wakes the orchestrator; it shows in its next digest.
- **`ask_user`** (agent or PM → you) puts a question card in the transcript and the inbox. The tool waits up to 4 minutes; if you haven't answered, the agent is told to finish what it can, and your later answer is sent to the session as a new message. This works the same on every provider.
- **`answer_question`** (PM → agent): a question from work the PM, the orchestrator or an automation started wakes the PM first. When the brief, its notes or the vision settle it, the PM answers it; the agent carries on and the inbox item closes as answered by the PM. Approvals, MCP servers' forms (their answers go to an external tool as data), and questions from sessions you started, always wait for you.
- **`schedule_wakeup`** (orchestrator or PM → itself): wake me in N minutes, or at a time up to 7 days ahead, with a note. When it's due, Agent Rishi wakes them with the note and the usual status digest, so they can check on work or try again later without you prompting them. Wake-ups survive restarts; `list_wakeups` and `cancel_wakeup` manage them (at most 20 pending each).
- **`start_session` with `reportTo: "orchestrator"`** (PM): for work the orchestrator passed on. It is set by itself when the PM starts work in a turn about such a request. When the session finishes (calls `finish`) or fails, the orchestrator is woken with the result too, so it can tell you. When the agent just stops without `finish`, the PM reports; if the PM ends its turn without telling the orchestrator and none of that work is still going on, Agent Rishi passes the PM's closing answer on.

## The inbox

The inbox collects everything waiting on you:

| Kind | Examples |
|---|---|
| Question | An agent or PM used `ask_user` |
| Approval | A risky action under the default autonomy level |
| PR review | A session's PR is out of draft and its checks passed |
| Failed run | A session or automation run failed |
| Triage | "Should I take this on?" for a triaged issue |
| Conflict | A start request that matched running work |
| Automation result | Results flagged for attention, the factory digest, budget alerts |
| Message | A message addressed to you |

Each item links to its session, issue and PR, and can be answered in place. The sidebar shows the count, and the **Waiting on you** box lists the top items. Toasts are on by default; browser notifications are opt-in in **Settings → Notifications**.

### Failed runs

- **One item per run.** A session has one **Failed run** item. If it fails again (another crash, a Retry that fails), the same item is updated with the latest error and counts the attempts ("Failed 3 times"). A second item is never added, but each failure still wakes the PM, reaches the orchestrator for work it passed on, and fires `session.failed` automations.
- **Retry is honest.** **Retry** runs the session again on its provider. While that provider can't run (not installed, too old, signed out, at its usage limit), Retry is off. The item says why and what fixes it ("Codex is not signed in. Fix it with `codex login`"), and **Continue on another provider** hands the work off instead. A retry that fails says why in its toast ("Retry failed", with the error) and updates the same item. Before refusing, Agent Rishi checks the provider again, so Retry works right after you sign in or update the CLI.
- **Failed runs settle on their own.** An item resolves itself, with a short note, once its work has moved on: the session ran again, another session doing the same work succeeded (a re-run, a hand-off or a fork; not a reviewer on the same issue), a pull request of the work merged (or the session's own was closed), the factory item for the work is done or dropped, or the same work failed again the same way in a later session (its newer item is the one that counts). This also runs when Agent Rishi starts, so items left from earlier settle too. The note shows under **Recently resolved** ("Resolved 2m ago · PR #12 merged").
- **The factory's own failures never wait on you.** A factory reviewer or builder that fails is restarted by the factory, on another provider when its own can't run, so its failure is recorded already settled (see [the software factory](software-factory.md#settings-and-limits)).
- **Dismiss all** next to **Failed runs** clears them all at once.

Not everything that lands in the inbox needs you, so Agent Rishi tags each item and only some kinds raise a toast or a notification. **Settings → Notifications → Notify me about** has four switches:

| Category | What it covers | Default |
|---|---|---|
| Needs you | PRs only a person can merge (auto-merge off, an untrusted author, a protected area), factory decisions flagged `needsHuman`, start conflicts, budget alerts | On |
| Failures | Failed runs of sessions you or a PM started, a paused factory loop, a regression after a merge, a worktree that couldn't be removed | On |
| Factory activity | What the factory handles itself: its decisions, the PRs it reviews and merges, its own sessions' failures, stopped items, the daily digest | Off |
| Automations | Automation results and triage decisions | On |

Switched-off categories still land in the inbox (and the factory's in the daily digest). Several updates within a few seconds become one toast ("4 updates from the factory"), and at most three toasts are on screen at once. A toast says what happened in one line, and **Open** goes to the thing itself: a failed run opens its session, anything else opens the inbox scrolled to that item (or conflict). Browser and system notifications group bursts the same way and show the structured Inbox summary. Open the item for the full details.

Approvals and questions block an agent until you answer, so they also play a short chime (turn it off with **Sound when an agent needs you**), keep a toast on screen until you open or resolve them, put a pink dot on the tab icon, and make a background tab's title alternate with "⏳ Waiting on you".

![The inbox](images/inbox.png)

<div align="center">

# Agent Rishi

**One home for all your coding agents.** Start with a single agent helping you code. Run several at once, across every provider and project. When you're ready, turn your backlog over to a software factory, or let a dark factory find the work and do it on its own.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 24+](https://img.shields.io/badge/node-%3E%3D24-339933)
![Windows, macOS, Linux](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-555)

</div>

![An Agent Rishi agent session: the conversation on the left, the changes the agent made on the right](docs/images/session.png)

```sh
git clone https://github.com/sventkrtl/agent-rishi.git && cd agent-rishi
pnpm install && pnpm build
node apps/cli/dist/cli.js
```

That's it. Agent Rishi opens in your browser and uses the coding agents you already have installed and signed in. There's no account to create, no license key, no cloud service and no tracking. Everything stays on your computer.

Prefer an app with its own window? [Install the desktop app](#install-the-desktop-app): it needs no Node.js, and it tells you when a new version is out.

---

## Contents

- [What is Agent Rishi?](#what-is-agent-rishi)
- [It grows with you: four levels](#it-grows-with-you-four-levels)
- [Works with the agents you already use](#works-with-the-agents-you-already-use)
- [Everything you need in one place](#everything-you-need-in-one-place)
- [Safe by default](#safe-by-default)
- [Install the desktop app](#install-the-desktop-app)
- [Get started from the source](#get-started-from-the-source)
- [FAQ](#faq)
- [Documentation](#documentation)
- [Contributing](#contributing) · [License](#license)

## What is Agent Rishi?

Coding agents like Claude Code and Codex are powerful, but they live in separate terminal windows. It's hard to keep track of what each one is doing, what it changed and what it cost, and harder still to run several of them at once without them tripping over each other.

Agent Rishi is the workspace around your agents. It gives every agent its own safe copy of your code and shows you what it's doing as it works. It collects every question, approval and finished pull request in one inbox. And it grows with you, from one agent to a factory that works through your issues while you do something else.

## It grows with you: four levels

You don't have to choose how big to go up front. Start small, and move up a level when you're ready. Every level keeps everything visible, so you always know what your agents did and why.

### 1. A single agent station

Open a project and start a session. You chat with an agent and watch it work. Its changes appear turn by turn, and you can see every file it touched.

- **Your code is never at risk.** Each session works in its own copy of the project on its own branch, so your own checkout is never touched.
- **Undo anything.** Every turn is saved, so you can roll files back to any earlier point.
- **Everything at hand.** The changes, the files, a terminal and a built-in browser sit next to the chat. The agent can open your app in the browser, click around and send you screenshots.
- **Plan first if you like.** On providers that support it, the agent proposes a plan and only starts changing code once you approve it.

### 2. Many stations, across providers and projects

Run as many sessions as you like, side by side, with different agents on different projects. Put Claude Code on one task and Codex on another, or ask a second agent to review the first one's work.

- **An orchestrator** you can talk to about all your projects at once ("what's going on?", "start a session to fix the login bug").
- **A project manager for each project.** It sorts incoming issues, starts sessions, keeps an eye on them and comes to you when it's unsure.
- **A Planning Team for the bigger things.** It researches, writes a plan, has it reviewed and estimates the cost. Nothing starts until you approve the plan and its budget.
- **One inbox** for everything that needs you: questions, approvals, pull requests ready for review, failed runs and budget alerts.
- **No duplicate work.** If you start something that's already running, Agent Rishi asks whether to wait, skip, join or start anyway.
- **They remember what you tell them.** Say "remember that…" once, and the orchestrator and the project managers know it from then on. "Forget that" works too.
- **Hand off between providers.** When one agent hits its usage limit, carry on in another with the same code and a summary of the work so far.
- **Always the newest model, if you like.** Turn on **Newest** for a role and it follows its provider's newest model. Where that could cost you money, such as on an API key, it asks first.

![Asking the orchestrator what's going on across projects](docs/images/orchestrator.png)

### 3. A software factory

Turn on the software factory for a project, and the GitHub issues you file become pull requests. You file an issue, and a team of agents takes it from there:

- **Bugs** are reproduced with a failing test, fixed, and reviewed.
- **Features** are planned, built to a spec with tests, and reviewed.
- **Docs changes** are written and checked.

Every pull request comes with its test results, and screenshots when the look of the app changed. A second agent, usually on a different provider, reviews the work before it reaches you. Auto-merge stays off by default so you review CI and merge manually. Only issues from people you trust are picked up.

![The factory panel: the live Bug, Feature and Docs pipelines, the agent pool and the budget](docs/images/factory-panel.png)

### 4. A dark factory

A dark factory doesn't wait for you to file issues. You write down your vision for the app, and a scout regularly reviews the app against it. It files issues for what's missing or broken, and the factory builds them. You set the direction and the limits, then step away.

- **Watch it work.** The Factory view shows every agent at its station as work moves from intake to merge, as a board or as a 3D factory floor.
- **It keeps going.** When a builder or a reviewer reaches its provider's usage limit, the work moves to another provider you allow, with everything done so far, or waits when the reset is near. When CI fails, the builder is told which test failed and why.
- **Stay in control.** Set how many agents run at once and a daily budget. Mark the areas agents must never touch. The factory pauses itself after repeated failures, and one click stops everything.
- **It learns.** Reviewers note the rules of your codebase, so later agents get them right the first time.

Both factory levels are **experimental**. Try them on a test repository first. Read [The software factory and the dark factory](docs/software-factory.md) before you start.

## Works with the agents you already use

Agent Rishi runs the coding agents you already have, with the logins you already have, including your subscriptions. You don't need API keys.

| Agent | What you need |
|---|---|
| [Claude Code](https://docs.claude.com/en/docs/claude-code) | `claude`, signed in with a Claude subscription or an API key |
| [Codex](https://developers.openai.com/codex/cli) | `codex`, signed in with ChatGPT or an API key |
| [OpenCode](https://opencode.ai) | `opencode` 2.2+, which can reach many more model providers, including models running on your own machine |
| [Grok Build](https://docs.grok.com/build/) (formerly Cursor) | `grok`, signed in with `grok login`, or an older Cursor CLI (`agent`) |
| [Gemini CLI](https://geminicli.com) | `gemini` 0.68+, signed in with your Google account |
| [Antigravity CLI](https://antigravity.google/docs/getting-started?tab=cli) | `agy` 1.5.12+, signed in with your Google account |

Have an API key, or a gateway of your company's? Add it as a **connection** and run agents on that instead. Its key is kept in the Vault, and the agents' commands never see it.

Mix and match freely. Each session picks its own agent and model, and the factory can build with one provider and review with another. You need at least one of them. The setup screen tells you which are ready and how to fix the rest.

## Everything you need in one place

- **Every change, visible.** See exactly what each turn changed, comment on lines and send your comments back to the agent, then commit and push from Agent Rishi.
- **GitHub, built in.** Agents open pull requests that link the issue and include their evidence: screenshots and test output. Review and merge without leaving Agent Rishi.
- **Automations.** Switch on background jobs per project, like a security audit, dependency updates, a UI review or issue triage. They run on a schedule or when something happens. Write your own in a few lines of Markdown. Everything is off until you turn it on.
- **Agents that stay up to date.** Agent Rishi checks your coding agents for new versions once a day and tells you, or updates them by itself while nothing uses them, if you choose that.
- **Your project folder stays current.** If you turn it on, the default branch in your own folder moves forward after each merge. A folder with changes of yours in it is left alone.
- **Know what it costs.** A usage report shows tokens and cost across providers, models and projects, small side jobs included, with daily charts, budgets and alerts. Subscription logins show what the same work would cost on the API.
- **Your agents' setup, in one editor.** Edit memory files (`CLAUDE.md`, `AGENTS.md`), skills, subagents, MCP servers and hooks for each provider. Changes go into the provider's own files, so they work in the terminal too.
- **Images for any agent.** Every agent can generate images, whatever its provider. A Claude agent building a landing page can make its own hero image.
- **Talk instead of type.** Dictate with push-to-talk, and have an agent's reply read aloud when it's done.
- **A Vault for secrets.** Save a token once and choose which project and which agents may use it. It reaches their commands as an environment variable, and its value is hidden in everything Agent Rishi stores or shows.
- **Runs where your code is.** Agents work on this computer, in a WSL distribution, on another machine over SSH, or in a Docker container (experimental).
- **Next-step suggestions.** When an agent finishes, Agent Rishi suggests a few follow-up prompts you can send with one click.
- **From your phone.** Turn on network access, scan a QR code, and check on your agents from your phone or tablet.

![The inbox with a conflict, an approval and a pull request ready for review](docs/images/inbox.png)

![The usage report: totals, daily spend by model and a breakdown per model](docs/images/usage-reports.png)

## Safe by default

- **Private.** Agent Rishi runs on your computer. Your code and conversations stay there. No account, no cloud service, no tracking.
- **Locked to your machine.** Only your own computer can reach Agent Rishi, and every request needs a secret key unique to your install. Phone access is opt-in and password protected.
- **Risky actions ask first.** By default agents can edit and run ordinary commands in their own copy of the code. Anything risky comes to your inbox for approval first: changing files outside the project, force-pushing, deleting branches, installing software globally, or touching secrets.
- **Made for bad days.** Each turn's saved point is written safely to disk. After a power cut Agent Rishi checks your repositories, sets its own damaged files aside and tells you about yours without touching them.
- **No stored logins.** Agent Rishi uses your agents' and GitHub's own sign-ins and never stores them. API keys and secrets you add yourself are encrypted in the Vault, and the key to the Vault is in your operating system's keychain.

Full details: [Security](docs/security.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Install the desktop app

The desktop app has its own window, a tray icon and notifications, and it brings its own Node.js. It comes in three editions built from this repository:

| Edition | For | Download |
|---|---|---|
| **Agent Rishi Solo** | One person who runs a whole company, technical and business work, with agent teams | [Windows and Linux](https://github.com/sventkrtl/agent-rishi-solo-releases/releases/latest) |
| **Agent Rishi Enterprise** | A department in a company, with the models the company allows | [Linux](https://github.com/sventkrtl/agent-rishi-enterprise-releases/releases/latest) |
| **Agent Rishi** | The base both are built on | [Windows and Linux](https://github.com/sventkrtl/agent-rishi/releases/latest), for people with access to this repository |

- **Windows:** run the `.exe`. It installs for your user only. The builds aren't signed yet, so Windows warns you: choose **More info**, then **Run anyway**.
- **Linux:** make the `.AppImage` executable and run it, or install the `.deb` with `sudo apt install ./<file>.deb`.

**Updates.** The app looks for a new version when it starts and every 6 hours, and a banner offers it. **Settings › General › Updates** can also install new versions by itself, or never look. Versions up to 0.12.7 never looked: install 0.12.8 or newer once by hand, over the old one, and your data stays.

Each edition keeps its own data, so they can be installed side by side. More in [The desktop app](docs/desktop.md) and [Editions](editions/README.md).

## Get started from the source

**You need**

- **Node.js 24 or newer**
- **git**, with your name and email set
- **At least one coding agent**, installed and signed in (see the table above)
- *Optional:* the **GitHub CLI** (`gh auth login`) for issues, pull requests and the factories
- *Optional:* **Chrome or Edge** for the built-in browser

**Run it**

```sh
pnpm install && pnpm build
node apps/cli/dist/cli.js --home ~/.agent-rishi --port 4347
```

`cd apps/cli && npm link` puts an `agent-rishi` command on your PATH that runs the same build.

1. **The setup checklist** finds your agents, GitHub and git, and only asks about what's missing. Each problem has a one-click fix: an install command, or a **Sign in** button.
2. **Add a project.** Pick a folder on your computer, or paste a GitHub link to clone one.
3. **Start a session** and tell the agent what to build.

![The first-run setup checklist](docs/images/setup.png)

Something not working? Run `agent-rishi doctor` to check your setup from the terminal. For a full walkthrough, see [Getting started](docs/getting-started.md).

A checkout updates from git: `git pull`, `pnpm install` and `pnpm build`, then restart it. There is no npm package: one with this name is not ours. Command-line options, settings files and update details are in the [Reference](docs/reference.md).

## FAQ

**Do I need API keys?**
No. Agent Rishi uses your agents' own logins, including Claude, ChatGPT, Grok Build (formerly Cursor) and Google subscriptions. API keys are only an optional extra for some image and voice features. Check your provider's terms for how your plan may be used.

**Where does my data go?**
Nowhere. It stays on your computer, in `~/.agent-rishi/` (Solo: `~/.agent-rishi-solo/`, Enterprise: `~/.agent-rishi-enterprise/`). The only network traffic is your agents talking to their providers, GitHub (if you use it), any optional services you turn on, the desktop app asking GitHub Releases for new versions, and a daily look at the npm registry for new versions of your coding agents. You can turn both checks off.

**Is there telemetry?**
No. Agent Rishi sends no usage data anywhere.

**Does it work without GitHub?**
Yes. Sessions, the workbench and automations all work on local folders. Issues, pull requests and the factories need GitHub.

**Will it mess up my code?**
No. Agents work in their own copies of your project on their own branches. Your own checkout and branch are never touched, unless you turn on the setting that keeps its default branch up to date. That only ever moves a clean folder forward.

**What if I close the terminal?**
Agents in the middle of a task keep going. Run `agent-rishi` again and it picks up where it left off. `agent-rishi stop` stops everything.

**Which platforms does it run on?**
From the source on Windows, macOS and Linux. The installers are for Windows and Linux.

**Is the dark factory safe to leave running?**
It's experimental. Start with the software factory on a test repository with auto-merge off (manual PR merge only). Set a budget, the people you trust and the areas agents must not touch, and keep the stop button in reach. See [The software factory and the dark factory](docs/software-factory.md).

## Documentation

| Guide | |
|---|---|
| [Getting started](docs/getting-started.md) | Install, setup, your first project and session |
| [The desktop app](docs/desktop.md) | Install, notifications, updates and where data lives |
| [Orchestration](docs/orchestration.md) | The orchestrator, project managers and agent sessions |
| [Workbench](docs/workbench.md) | Changes, comments, undo, forks, hand-offs, files, terminal, browser and search |
| [GitHub](docs/github.md) | Issues, pull requests, checks, reviews and evidence |
| [Automations](docs/automations.md) | Background jobs, schedules and writing your own |
| [The software factory and the dark factory](docs/software-factory.md) | Modes, pipelines, trusted authors, the scout, the vision, limits and the stop button |
| [How the factory loop works](docs/factory-loop.md) | What the factory does step by step |
| [Agent configuration](docs/agent-config.md) | Memory, skills, subagents, MCP servers and hooks |
| [Voice and images](docs/voice-and-images.md) | Dictation, read-aloud and image generation |
| [Usage and costs](docs/usage-and-costs.md) | Reports, budgets and rate limits |
| [Phones, tablets and network access](docs/remote-access.md) | Using Agent Rishi from your phone |
| [Security](docs/security.md) | The security model in detail |
| [Troubleshooting](docs/troubleshooting.md) | `doctor`, logs and common problems |
| [Reference](docs/reference.md) | Settings, data folder, command-line options and updates |
| [Architecture](docs/architecture.md) | How Agent Rishi is built |
| [Editions](editions/README.md) | Solo and Enterprise: what they are, and how they are built and released |
| [The Foundation](docs/foundation.md) | The design of the Vault, connections, model profiles, teams and budgets |
| [Evals](docs/evals.md) | How agents' work is measured |
| [Whole-flow checks](docs/whole-flow-checks.md) | The main flows run with real models: results, faults found and what isn't covered |

The pictures in this README and in the guides show the real app with an invented project.

## Contributing

Bug reports, ideas and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) to get set up, and [CHANGELOG.md](CHANGELOG.md) for what's changed.

## License

Agent Rishi by Quantum Rishi Pvt Ltd. Released under the [MIT License](LICENSE).

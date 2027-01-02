# Troubleshooting

## Start with `doctor`

```sh
agent-rishi doctor
```

It runs the same checks as the setup screen and prints one line per item, then the command that fixes each problem:

```
ok  Agent Rishi              0.1.0
ok  Data directory       C:\Users\you\.agent-rishi
ok  Server               running on port 4317 (pid 12345)
ok  Runner               running on port 51234 (pid 12346)
ok  Terminals            node-pty
ok  Keychain             @napi-rs/keyring
ok  Claude Code          2.1.318 - Signed in
ok  Claude Code support  SDK 0.3.318 in C:\Users\you\.agent-rishi\deps
--  Codex                Codex is not installed
ok  OpenCode             2.2.7 - Connected: Anthropic, OpenAI
ok  GitHub CLI           2.83.0 - Signed in
ok  git                  2.51.0 - Identity configured
ok  Browser              Microsoft Edge
ok  Node.js              Node.js 24.16.0

To fix:
  Codex: npm install -g @openai/codex
```

`ok` passed, `!!` is a warning, `--` is missing, `xx` is an error. `doctor` exits non-zero when Agent Rishi can't run a session (no signed-in agent provider, or Node or git missing). Use `--home <dir>` to check another data directory.

## Logs and state

| What | Where |
|---|---|
| Runner output | `~/.agent-rishi/logs/runner.log` |
| Server log lines | Run with `AGENT_RISHI_DEBUG=1 agent-rishi` to print them in the terminal. The desktop app always writes them to `~/.agent-rishi/logs/desktop-server.log` (moved to `desktop-server.log.1` past 5 MB) |
| Running server | `~/.agent-rishi/server.json` (port and pid) |
| Running runner | `~/.agent-rishi/runner/runner.json` (port, pid and version) |
| Database | `~/.agent-rishi/agent-rishi.db` (SQLite, WAL mode) |
| Database backups | `~/.agent-rishi/backups/db/` (see [The database is damaged](#the-database-is-damaged-or-you-want-an-earlier-copy)) |
| Config-file backups | `~/.agent-rishi/backups/` |
| Claude Code support (Claude Agent SDK) | `~/.agent-rishi/deps/` |

On Windows `~` is your user folder, for example `C:\Users\you\.agent-rishi`. If you set `AGENT_RISHI_HOME` or `--home`, look there instead.

## Common problems

### "Port 4317 is in use"

Another program (or another Agent Rishi with a different home) has the port. Start on another one:

```sh
agent-rishi --port 4400
```

If it's a stale Agent Rishi, `agent-rishi stop` then start again.

### The page says "Agent Rishi is locked"

The browser isn't signed in, for example after an update to a version with new sign-ins, 90 days, clearing cookies, using another browser, or changing the port. Run `agent-rishi` again: it prints and opens an authenticated link, even when Agent Rishi is already running.

### "Agent Rishi needs Node.js 24 or newer"

Install Node.js 24 or later from <https://nodejs.org>, or with your version manager (`nvm install 24`, `fnm install 24`, `volta install node@24`). Check with `node --version` in the same terminal you run `agent-rishi` from.

### Claude Code, Codex or OpenCode is installed but broken

The setup row says, for example, **"Claude Code is installed but broken: `C:\Users\you\AppData\Roaming\npm\claude.cmd` points at a missing package. Reinstall it, or remove the leftover shim."** Agent Rishi found the tool's file, but it doesn't run. Usually it's an npm shim (`claude.cmd`, `claude.ps1`, or a link in npm's `bin` folder) whose package was removed or only half installed. Typing `claude` in a terminal fails the same way, often with *"The term '' is not recognized"* in PowerShell. Open **Details** on the row to see every broken copy and what it points at.

Fix it in one of two ways:

- **Reinstall** the tool the way you want to use it, for example the native installer (`irm https://claude.ai/install.ps1 | iex` on Windows, `curl -fsSL https://claude.ai/install.sh | bash` elsewhere) or `npm install -g @anthropic-ai/claude-code`.
- **Remove the leftover shim** if you've moved to another install. With npm: `npm uninstall -g @anthropic-ai/claude-code` (or `@openai/codex`), then delete any `claude*` / `codex*` files left in npm's global folder (`%APPDATA%\npm` on Windows, `$(npm prefix -g)/bin` elsewhere).

Then press **Re-check**. You don't need to restart Agent Rishi.

Where Agent Rishi looks, in order:

1. Your PATH, as Agent Rishi sees it. On Windows, **Re-check** first adds folders that were added to your user or system `Path` since Agent Rishi started.
2. The installers' own folders, even when they aren't on your PATH:
   - Claude Code: `~/.local/bin/claude` (`%USERPROFILE%\.local\bin\claude.exe` on Windows), then `~/.claude/local/claude`.
   - Codex: `~/.local/bin/codex`, then `~/.codex/packages/standalone/current` (or under `CODEX_HOME`).
   - OpenCode: `~/.opencode/bin/opencode` (`%USERPROFILE%\.opencode\bin\opencode.exe` on Windows), where its install script puts it; `/opt/homebrew/bin/opencode` and `/usr/local/bin/opencode` on macOS.
   - Grok Build (formerly Cursor): `grok` (`~/.grok/bin/grok`, or `grok.exe` on Windows), `cursor-agent`, or an `agent` whose `--version` is Grok Build's (`grok 2.0.31 (...) [unified]`) or old Cursor's dated build (`2026.10.22-…`): `~/.local/bin/agent`, and `%LOCALAPPDATA%\cursor-agent\agent.cmd` on Windows. When both are installed, Grok Build is preferred.
   - Gemini CLI: npm's global folder (on your PATH); `/opt/homebrew/bin/gemini` and `/usr/local/bin/gemini` on macOS.
   - GitHub CLI: `C:\Program Files\GitHub CLI\gh.exe` on Windows; `/opt/homebrew/bin/gh` and `/usr/local/bin/gh` on macOS.

The first copy that answers `--version` is used for detection, for sessions and for **Sign in**, so a working native install wins over a broken shim earlier on PATH. When the native installer says its folder *"is not in your PATH"*, Agent Rishi still finds it; add the folder to your PATH if you also want `claude` to work in your own terminals.

### Claude Code, Codex or OpenCode shows as not signed in

Use **Sign in** on the setup checklist, or run the CLI's own login in a terminal and re-check:

```sh
claude auth login
codex login
opencode auth login
grok login
gemini
agy acp --login
gh auth login
```

A Claude login close to expiry shows as a warning; signing in again clears it.

**Sign in** runs the copy Agent Rishi found by its full path (in PowerShell, for example `& 'C:\Users\you\.local\bin\claude.exe' auth login`), so it works even when that copy isn't on your PATH. If the row says **"Could not read the Claude login state"**, Agent Rishi ran `claude auth status` but couldn't understand the answer. Open **Details** to see the exit code and output.

OpenCode with no connected provider is a warning rather than an error: its own free models work without an account. `opencode auth login` connects a provider (Anthropic, OpenAI, and many more); API keys in your environment and providers in `opencode.json` count too. Agent Rishi checks with `opencode auth list --standalone`, which runs a private OpenCode server for a few seconds and never starts or touches OpenCode's background service.

**"This is the Windows OpenCode …, which can't be used from WSL"**: Agent Rishi runs in WSL and found only the copy installed on Windows, through the Windows PATH. Install OpenCode in WSL too.

### No session titles or follow-ups with OpenCode's free models

The log says `Free usage limit reached. Free models work in OpenCode`. OpenCode's free models run whole agent sessions, but OpenCode refuses them for the short one-shot calls titles, follow-ups and read-aloud summaries use (Settings → **Utility model**), in a session without tools too. Choose a model from another signed-in provider there. Follow-ups the agent suggests itself still appear.

### A long conversation on an API-key connection fails with "Invalid request"

The conversation and the answer together no longer fit the model's context window. Open **Settings → Connections** and choose **Check** on that connection: Agent Rishi then reads each model's limits from the provider, and the session compacts itself at its next message. If the provider's list has no limits, use **Compact now** in the session, or start a fresh one.

### Some of a connection's models don't pass the check

Settings show the provider's reason beside the model when its list gives one: decision and embedding models can't chat, and some models must first be enabled for your organisation by the provider. Your key and the other models are fine.

### The orchestrator or a PM runs on a provider I can't use

Their turns fail with the provider's own error, such as "Not logged in", and the model picker in their chat shows the other providers greyed out. A session can't change provider, so the picker can't move them. Open **Settings → Providers → Defaults per role** (the picker's **Change provider** goes there) and choose a provider you are signed in to for **Orchestrator** and **Project managers**. The next message you send starts a fresh orchestrator or PM on it, and messages that were still waiting for the old provider are sent to it. If the setting already named that provider and they still run on the old one (it was chosen in a version that couldn't move them), choose another provider and then that one again. See [orchestration](orchestration.md).

### Agent Rishi's sessions show up in the Codex app

The Codex apps (the ChatGPT desktop app's Codex, the Codex IDE extension) list every Codex conversation on your machine as yours, including the ones Agent Rishi starts for factory reviewers, builders, PMs and other sessions. Agent Rishi keeps its own out of that list.

**An Agent Rishi conversation is visible in the Codex app only while one of its turns is running.** The rest of the time it is under the app's **Archived** conversations. Agent Rishi archives it when the turn ends, and unarchives it just before the next turn, a resume or a fork, so Agent Rishi's sessions keep their full history. Your own conversations are never touched.

- A copy Agent Rishi makes when you fork a session is archived as soon as it is made.
- A turn that fails to start, an interrupted turn, and a Codex process that crashes all leave the conversation archived.
- If Agent Rishi itself is killed mid-turn, it archives what was left in the list the next time it starts.
- One exception: a session whose agent started Codex sub-agents stays visible until you stop or archive the session (or Agent Rishi restarts). Archiving it earlier could cut off agents its next turn still talks to.

Sessions from older Agent Rishi versions are still listed. To hide them, open **Settings → Providers → Provider apps** and choose **Review** next to **Hide Agent Rishi's sessions from the Codex app**. Agent Rishi lists the conversations it started that the Codex app still shows (found by its own record of them, never by their titles) and archives them once you confirm. They are archived, not deleted: they appear under the Codex app's archived conversations, and Agent Rishi can still resume and fork them.

Claude Code, OpenCode and Gemini CLI don't add Agent Rishi's sessions to your own lists. Claude Code labels them as SDK sessions, which its `/resume` leaves out. OpenCode's are archived. Gemini CLI lists sessions per folder, and Agent Rishi's run in their own worktrees. The Cursor CLI does list them; see the next section.

### Agent Rishi's sessions show up in the Cursor CLI's chat list

Since Cursor CLI 2026.07.06, its chat picker (`agent ls`, `agent --resume` and `/resume`) opens on **All chats**, which lists the CLI chats from every folder on your machine. That includes the chats Agent Rishi starts for its Cursor sessions: agent sessions, factory builders and reviewers, PMs and the orchestrator. The Cursor CLI has no way to archive or hide a chat, and no way to start one it doesn't keep, so Agent Rishi can't keep its chats out of that list as it does for [Codex](#agent-rishis-sessions-show-up-in-the-codex-app). **Settings → Providers → Provider apps** doesn't offer Cursor for the same reason.

To see only your own chats:

- Switch the picker to its **This workspace** tab, or run `agent resume` (or `agent --continue`) from your project folder. Cursor keeps each folder's chats apart. Agent Rishi's agent sessions run in their own worktrees under `~/.agent-rishi/wt/`, and the orchestrator runs in `~/.agent-rishi/orchestrator/`, so their chats aren't in your project's list. The exception is a PM on Cursor: it works in the project root, so its chat is listed there too.
- The Cursor editor keeps its chats apart from the CLI's, so Agent Rishi's never appear in the editor's chat history or its Agents window.

Don't delete Agent Rishi's chats (with Backspace or Delete in `agent ls`, or from Cursor's folders on disk). Agent Rishi resumes a Cursor session by loading its chat, for example after a restart or when it brings an archived session back. Once the chat is gone, the session says *"Could not resume Cursor session … started a new one"* and the agent starts over without its earlier turns. Agent Rishi's own transcript of the session is kept.

### Grok Build (formerly Cursor) asks for `grok update` or `agent update`

Agent Rishi drives Grok Build through its ACP server (`grok acp`) and older dated Cursor CLI builds through `agent acp`. Run `grok update` (or reinstall with `curl -fsSL https://x.ai/cli/unified/install.sh | bash`, or `irm https://x.ai/cli/unified/install.ps1 | iex` on Windows; for an older dated Cursor build, run `agent update`), then press **Re-check**. Another program named `grok` or `agent` on your PATH is passed over: Agent Rishi accepts only Grok Build's unified `--version` banner or a dated Cursor build, and prefers Grok Build when both are installed.

Grok Build and Cursor's own permission settings (`.grok/config.toml` `[permission]` allow rules, `.grok/hooks/*.json`, `~/.cursor/cli-config.json`, a project's `.cursor/cli.json`, and `.cursor/hooks.json`) apply before Agent Rishi's: what they allow runs without asking, so Agent Rishi can only judge what the CLI asks about. Keep their allowlists short if you rely on Agent Rishi's levels. A session whose worktree has rules or hooks in any of those files names them in a warning in its first turn, and an agent that tries to change them asks you first (except Codex, whose writes inside its sandbox Agent Rishi doesn't see; see [Agents' own allow-lists](security.md#agents-own-allow-lists)). Note that Grok Build was tested against real 2.0.31 behaviour on Windows (free `cursor.com` account); longer real work has not been tested yet.

### "This worktree has Gemini CLI settings that run tools without asking"

The project's `.gemini/settings.json` lets some tools run without asking (`tools.allowed`, `tools.autoAccept`, `mcp.allowed`, or an MCP server marked `trust`), or its `.gemini/policies` files have `allow` rules. Agent Rishi starts Gemini CLI with an admin policy that still asks before commands, and before edits and MCP tools outside plan mode, but anything else those settings allow runs without Agent Rishi seeing it. Remove the settings if you didn't add them on purpose. If Gemini CLI prints "Ignoring --admin-policy because system policies are already defined", your machine has Gemini CLI system policies, and those decide instead of Agent Rishi's.

### A Gemini CLI deny rule doesn't apply in Agent Rishi

Agent Rishi repeats your Gemini CLI rules for commands, edits and MCP tools above its own admin policy, so what they deny stays denied (see [Permissions](security.md#permissions)). It reads them when a session starts, from `~/.gemini/policies` (in `$GEMINI_CLI_HOME` when set), the project's `.gemini/policies`, and the tool and MCP server lists of your and the project's `settings.json`. A rule elsewhere isn't repeated: in a Gemini CLI extension, in system settings, or in a folder named by `policyPaths`. Move it to `~/.gemini/policies`. A policy file Gemini CLI can't load (not TOML, or a rule with a field it doesn't accept) is skipped whole, as Gemini CLI skips it. Start a new session after changing your rules.

### Gemini CLI asks for an update, or its login can't be confirmed

Agent Rishi needs Gemini CLI **0.68.0** or newer: older versions don't say which MCP server a tool call belongs to, so Agent Rishi's own tools would be refused in read-only sessions. Run `npm install -g @google/gemini-cli@latest` (or `brew upgrade gemini-cli`), then press **Re-check**.

Gemini CLI has no command that reports its login, so Agent Rishi reads the method you chose in Gemini CLI's settings (`~/.gemini/settings.json`, or under `GEMINI_CLI_HOME`), your Google account's email, and which login variables are set, never a credential:

- **"Not signed in to Gemini CLI"**: no login method is chosen and `GEMINI_API_KEY` isn't set. **Sign in** runs `gemini`, which asks how you want to sign in (Google, a Gemini API key or Vertex AI); finish there, close it, then **Re-check**.
- **"Could not confirm the Gemini CLI login"**: you chose a method Agent Rishi can't see from outside, such as a Google login kept in your system keychain, or `GEMINI_API_KEY` in a `.env` file Gemini CLI reads but Agent Rishi's environment doesn't have. Sessions still start; if one fails with "Gemini CLI is not signed in", run `gemini` once in a terminal and sign in.

Agent Rishi never signs Gemini CLI in itself, so it never changes the login method you chose. Gemini CLI's own permission rules apply before Agent Rishi's: what its policy files, `tools.allowed` or an MCP server marked `trust` in its settings allow runs without asking, so Agent Rishi can only judge what Gemini CLI asks about.

### OpenCode is installed but shows as unsupported

Agent Rishi drives OpenCode 2 (its v2 server API, 2.2 or newer). OpenCode 1 (the `opencode-ai` npm package) is a different API. Install OpenCode 2 with `npm install -g @opencode/cli` (or `curl -fsSL https://opencode.ai/v2/install | bash`), and update an older 2.x with `opencode upgrade`.

### "Claude Code support could not be installed"

Agent Rishi doesn't ship the Claude Agent SDK. The first time it's needed (on the setup screen, or by the first Claude session), Agent Rishi installs it from npm into `~/.agent-rishi/deps/`. That's about 5 MB, without the SDK's platform binaries or peer packages. If the install fails, the setup row and the session error show npm's reason, usually a network, proxy or registry problem. Fix that, then retry in one of these ways:

- **Retry** on the Claude Code support row (Settings > First-run setup).
- Start the Claude session again.
- Run `agent-rishi doctor --install`, which prints npm's output as it installs.

npm uses your normal configuration (`.npmrc`, `npm_config_registry`, proxy settings). If the folder ends up broken, delete `~/.agent-rishi/deps/` and retry. A `.install.lock` left by a crashed install is cleared automatically once its process is gone, or after 10 minutes.

### The desktop app never offers an update

- **It is version 0.12.7 or older.** Those versions never looked, and **Settings › About** says "Update checks are off". Install the [latest release](desktop.md#install) once by hand, over the old one; your data stays.
- **"This app's releases aren't public"** in About: the app can't see its release repository. Install new versions by hand.
- **"Couldn't reach GitHub"**: try **Check now** in a minute.
- Otherwise look at **Settings › General › Updates**, and for `updater:` lines in `logs/desktop.log` in the data folder.

### An npm update failed or won't apply

This is about a copy installed from npm, which Agent Rishi doesn't offer today. One-click updates install into `~/.agent-rishi/app/<version>/` with npm, then Agent Rishi restarts into the new version (see [Updating](reference.md#updating)).

- **"Couldn't update to X: npm install exited ..."**: npm's reason follows, usually a network, proxy or registry problem. npm uses your normal configuration (`.npmrc`, proxy settings). Fix it, then press **Retry**, or run `agent-rishi update` to see npm's full output.
- **"Update installed. Restart Agent Rishi to finish"**: Agent Rishi couldn't restart itself (it wasn't started by the `agent-rishi` command, or the new version didn't answer within two minutes). Run `agent-rishi stop`, then start it again the usual way; the new version starts.
- **"Agent Rishi X exited before it started"**: the new version crashed on start, so Agent Rishi went back to the old one and shows the error. Check the terminal output, then retry or report it. `agent-rishi update --rollback` (or **Roll back** in Settings > About) also goes back.
- **"Agent Rishi X ... can't start (...); running Y instead"**: the installed version's files are incomplete (an interrupted install, cleaned folder or antivirus). Run `agent-rishi update` to reinstall it, or delete `~/.agent-rishi/app/<version>/` and `~/.agent-rishi/app/current.json` to run the copy you launched.
- **`agent-rishi` still starts the old version**: run `agent-rishi doctor` and look at *Launched copy*, *Installed versions* and *Current version*. A copy you launched that is newer than the installed one always wins, and a source checkout never switches.
- A `.install.lock` in `~/.agent-rishi/app` left by a crashed install is cleared once its process is gone, or after 10 minutes. Old versions are pruned to the current and previous ones; a folder still in use on Windows is removed on a later update.

### "older than the tested minimum"

Agent Rishi pins the Claude Agent SDK and the Codex protocol to versions it has been tested against, and reports CLIs that are too old (Claude Code 2.1.250+, Codex 0.160.0+, OpenCode 2.2.0+). Update them:

```sh
claude update
npm install -g @openai/codex@latest
opencode upgrade
```

### "The runner exited during start-up" or "did not start within 300 s"

While Agent Rishi waits for its runner, the sidebar says **Starting the runner…**. A slow start (security software scanning files, a busy or cold disk) is waited for; Agent Rishi only gives up on a runner that hasn't started after five minutes. If the runner process exits during start-up, the error (hover the status in the sidebar, or see the server log) ends with the last lines of `~/.agent-rishi/logs/runner.log`. A native module that failed to load (`node-pty`) usually means a broken or partial install: install the dependencies again (`pnpm install --force`, then `pnpm build`). Security software that blocks new processes can also cause it.

### Tests, installs or builds behave differently in agent sessions

Agent sessions run with `CI=true`, because an agent's shell can't answer prompts (such as pnpm's "The modules directory will be removed and reinstalled from scratch. Proceed?"). Your project's tools then behave as they do in CI:

- **Playwright:** with `reuseExistingServer: !process.env.CI`, the agent's test run starts its own dev server and fails if yours is already running; `forbidOnly: !!process.env.CI` fails on a `test.only`; `retries: process.env.CI ? 2 : 0` retries failing tests without saying so.
- **Installs:** `pnpm install` keeps the lockfile frozen, and Yarn Berry turns on `enableImmutableInstalls`, so `yarn install` fails after an agent edits `package.json` instead of updating `yarn.lock`.
- **Builds and tests:** Create React App and similar builds fail on warnings, test runners don't write new snapshots, and other tools switch to CI reporters or skip interactive setup.

To turn it off for one project, use **Settings → General → Agent environment** (or ask the orchestrator). Agent sessions opened after that get no `CI` from Agent Rishi; a session that's already running keeps its environment until it restarts. With it off, pnpm may ask again before reinstalling `node_modules`, so add `confirmModulesPurge: false` to the project's `pnpm-workspace.yaml`. To turn it off everywhere, set `CI=false` in the environment you start Agent Rishi from. Your own terminals never get `CI` from Agent Rishi.

### Agents keep running after I close the terminal

That's by design: the runner outlives the server so agents survive restarts. `agent-rishi stop` stops both.

### The browser panel is empty or says no browser was found

Agent Rishi uses an installed **Microsoft Edge** or **Google Chrome**. Install one, then re-check from the setup screen. The browser starts the first time you or an agent opens it.

### A session keeps asking after I changed the project's permissions

The project's **Permissions** (its Settings tab) and **Settings → Autonomy** are defaults for sessions you start afterwards. A session that exists keeps the level it was created with, also after you stop and resume it; a fork or a hand-off takes its source's. Open the session and change **Permissions** under its message box, or use **Apply to open sessions** in the project's Settings tab, under **Permissions**, to move every open session listed there to the project's level (it asks first when that raises a session's level). Either applies from the agent's next tool call (Codex: its next turn). The session's level is also shown in its **Details** panel.

Under **Supervised** every command asks, also ones that only read; that is what the level means. The project's autonomy mode (Manual, Assisted, the factory modes) doesn't change which commands ask. See [Security → Permissions](security.md#permissions).

### GitHub features are missing

- The folder needs a GitHub remote (`git remote -v`).
- `gh auth status` must show you signed in. **Settings → GitHub** shows what Agent Rishi sees.
- If you set `AGENT_RISHI_GITHUB_SYNC=0`, polling is off.
- A page or a tool that fails with **502** means something behind the server didn't answer: GitHub, or the runner. The [server log](#logs-and-state) names the request and the cause (`api: GET /api/prs/… answered 502 (github_error): …`).

### A session says it can't tell whether it ran

Agent Rishi stopped while the session was starting with a request, and nothing shows whether its agent had begun. It isn't sent again by itself, since the work could then be done twice. Look at its branch or worktree, then send the session a message to carry on, or stop it. An orchestrator or project manager that was only being opened needs nothing: its next message opens it.

### An automation didn't run

Check, in order: the master switch (**Settings → General → Automations**), the project's automations switch, the automation's own switch, whether the PM paused it, and its **Runs** tab. Skipped runs say why (`overlap`, `quiet_hours`, `daily_cap`, `factory_intake`, ...). A file automation with a YAML error is listed with the error on the Automations page.

### The factory isn't doing anything

Open the factory panel. A **paused** loop shows its reason (budget reached, repeated failures, a revert); resume it once you've looked. A **stopped** loop means a kill switch is on, either the project's or **Settings → General → Global factory kill switch**. **Draining: N items in flight** means someone chose **Finish current work, then stop**: nothing new starts until those items finish and the factory stops, or until you press **Resume**. Only issues opened after you enabled the mode, or labelled `agent-rishi-factory`, are picked up.

## Windows notes

Agent Rishi is tested on Windows first. Things worth knowing:

- **Install the CLIs normally.** The native Claude Code installer (`claude.exe`) and the npm `claude.cmd` / `codex.cmd` shims all work; Agent Rishi unwraps npm shims itself, so no shell is involved. The native installer's `%USERPROFILE%\.local\bin` is found even when it isn't on your PATH, and a PATH you change while Agent Rishi runs is picked up on **Re-check** (see [installed but broken](#claude-code-codex-or-opencode-is-installed-but-broken)).
- **Terminal shell.** Terminals open **PowerShell** (`powershell.exe`). To use PowerShell 7 or Git Bash, set `AGENT_RISHI_SHELL` before starting, for example in PowerShell:

  ```powershell
  $env:AGENT_RISHI_SHELL = "pwsh.exe"; agent-rishi
  ```

- **Long paths.** Worktrees live under short paths (`~/.agent-rishi/wt/<project>/<session>/`) to stay clear of the 260-character limit, but very deep repositories can still hit it. Enable long paths in git with `git config --global core.longpaths true`.
- **Projects in WSL.** A project folder in a WSL distro works under its `\\wsl.localhost\<distro>\…` or `\\wsl$\…` path, written in lower case up to the distro's name: Agent Rishi tells git to trust those folders for the processes it starts (git 2.46 or newer; older versions don't read the wildcard, so add the folder to `safe.directory` yourself, as git's message says). Your own terminals outside Agent Rishi still need that setting.
- **Keychain.** API keys are stored in **Windows Credential Manager** under the service name `agent-rishi`. If the keychain module can't load, Agent Rishi keeps keys in memory until it stops (start with `AGENT_RISHI_DEBUG=1` to see why).
- **Files in use.** Antivirus scanners and editors with the worktree open can briefly lock files; if removing a session's worktree fails, close what has it open and try again. Programs Agent Rishi's agents started there (a dev server run through the agent's shell) are ended before the removal, and when the session stops; your own editors and terminals are left alone. A removal that still fails shows up in the inbox under **Worktrees not removed**, with **Try again**.

## WSL and SSH targets

A target is added in **Settings → Execution targets**, and a project picks it in **project page → Settings → Execution**. **Test** there says what is missing. The machine needs:

- **The Agent Rishi CLI, in the version this computer runs.** Update it there when you update here: a target with another version is refused until then.
- **Node.js 24 and `agent-rishi` where a plain command finds them.** `wsl.exe` and `ssh` run commands without your login profile, so a PATH set in `~/.profile` or by a version manager isn't used. Give the CLI's full path as the runner binary; when `node` isn't found either, point it at a small script that starts both by full path.
- **git, and the agents' CLIs, installed and signed in there.** An agent whose CLI isn't ready there starts on another one that is, and its session says so; that one's sign-in pays for it. To keep the CLI you chose, install it on the target too. With none ready, or a CLI you named for that session, it fails and says why. Commits use that machine's git name and email.
- **An `origin` it can clone.** A GitHub project is cloned with your GitHub connection; any other `origin` with that machine's own access.

Good to know:

- **"has another runner than this project's sessions ran on"**: the project's folder on the target was deleted, or the target's settings point at another machine. The old sessions' clones aren't there. Point the target back, or archive those sessions and start new ones.
- **A session that can't be archived because the machine is off** keeps its clone. Archive it again once the machine is back.
- **WSL shuts a distro down when nothing from Windows uses it**, agents included, so closing Agent Rishi can end work that would go on with the Local target. The sessions go on from where they were when it runs again.
- **Deleting a target leaves clones behind** that an archive kept for their unpushed work. They are in the target's workspace root.

## The database is damaged, or you want an earlier copy

Agent Rishi keeps verified backups of its database in `~/.agent-rishi/backups/db/`, the newest seven:

- one before a new version first starts, ahead of its database updates;
- one a day while it runs;
- one whenever you run `agent-rishi backup`.

Each copy is checked before it is kept. `agent-rishi doctor` shows how many there are and how recent the newest is.

If Agent Rishi stopped unexpectedly (a crash, a power cut, the computer restarting), it checks the database the next time it starts. When the database is damaged it doesn't start on it and changes nothing; the message names the newest backup. To restore one:

```sh
agent-rishi stop
agent-rishi restore                 # list the backups, newest first
agent-rishi restore <name>          # put that backup in place
```

The database it replaces is kept next to it as `agent-rishi.db.before-restore-<time>`, never deleted. Restoring loses what happened after the backup was taken, also what you took back since. So a restore removes every Vault grant (grant again what you still want), ends every session's access token and stops the factory in every project until you start it again. Vault items you deleted or changed after the backup are back as they were: check them in Settings. Your repositories, worktrees and branches are not part of the database and are not touched.

## Damaged checkpoint refs or repository errors after a power cut

Agent Rishi saves turn checkpoints with Git's command-line `core.fsync` options (`core.fsync=loose-object,reference` and `core.fsyncMethod=fsync`) so checkpoint objects and refs are flushed to disk before a turn counts as saved. Your own Git configuration is never changed.

If the computer loses power or Agent Rishi stops unexpectedly, the next start checks each project's repository on the machine that hosts it:

- **Damaged Agent Rishi refs** (empty files, invalid content, or pointing to a missing object under `refs/agent-rishi/`) are **moved aside** into `~/.agent-rishi/quarantine/git-refs/` — never deleted. The matching checkpoint is marked **lost** in the Diff panel, and undo offers the checkpoint before it. Agent Rishi then retries `git fetch` automatically.
- **Anything of yours** (a branch, tag, remote ref, `HEAD`, index, object, or worktree metadata file) is **never modified** — Agent Rishi never runs `git gc`, `git prune`, `git reset`, or a forced checkout. It pauses new work in that project and posts an Inbox message naming each damaged item and the read-only Git command that shows more (for example `git show-ref --verify refs/heads/<branch>; git fsck --full` or `git status && git ls-files --stage`).
- **Offline vs damaged fetches:** when a `git fetch` fails because the remote is unreachable (offline, DNS, timeout, missing remote), Agent Rishi carries on from the local branch and notes that on the session. When it fails because the repository is damaged (`bad object`, `did not send all necessary objects`, corrupt object/ref/index), Agent Rishi refuses to start a new worktree from a stale local base and tells you why.
- **Interrupted work:** sessions cut off mid-turn carry on automatically when the provider supports resume, or are marked interrupted otherwise. Uncommitted files stay intact, and factory items do not lose a revise round over the interruption.
- **One Inbox message** summarizes what was checked, repaired, lost, and resumed after such a restart. When nothing was wrong (or after an ordinary restart/update), no message is posted.
- **Remote targets:** projects hosted on a WSL or SSH execution target runner are not checked by this startup check yet.

## Starting fresh

To reset Agent Rishi completely, stop it and remove the data directory. This deletes your projects list, sessions, transcripts, usage history and worktrees under `~/.agent-rishi/wt/` (commit or push anything you want to keep first). Your repositories and your provider, GitHub and keychain logins are not touched.

```sh
agent-rishi stop
# then delete ~/.agent-rishi (or your AGENT_RISHI_HOME)
```

Still stuck? [Open an issue](https://github.com/sventkrtl/agent-rishi/issues/new/choose) with the `agent-rishi doctor` output and the end of `runner.log` (check it for anything private first). Security problems go through a private report instead, see [SECURITY.md](../SECURITY.md).

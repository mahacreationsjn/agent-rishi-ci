# Reference

The technical details behind Agent Rishi: where it keeps its data, how to configure it, the command-line options and how updates work. New to Agent Rishi? Start with the [README](../README.md) and [Getting started](getting-started.md).

## Configuration

| What | Where |
|---|---|
| Data directory | `~/.agent-rishi/`, or `AGENT_RISHI_HOME`, or `--home <dir>` |
| Port | `4317` by default, or `--port <n>`. The runner picks a free loopback port itself |
| Settings | **Settings** in the UI, stored in `<home>/settings.json` (non-secret) |
| Usage prices and budgets | **Usage** in the UI, stored in `<home>/usage-settings.json` |
| API keys | Settings, stored in the OS keychain |
| Per-project setup | `.agent-rishi/project.json` in the repo: worktree setup commands, the dev server and the project's checks |
| Automations | `~/.agent-rishi/automations/*.md` (all projects) and `<repo>/.agent-rishi/automations/*.md` |
| Project vision | `<repo>/.agent-rishi/VISION.md` (software and dark factory) |

Inside the data directory:

```
~/.agent-rishi/
  agent-rishi.db            SQLite database (event log + projections)
  settings.json         settings
  install-token         the per-install token (mode 600 where supported)
  browser-sessions.json hashes of this computer's browser sign-ins
  sandbox/              temp folders and package caches of sandboxed agents
  server.json           running server's port and pid
  runner/               runner lock file and event journal
  wt/<project>/<id>/    agent worktrees (short paths for Windows)
  artifacts/            screenshots and files shared in chat
  orchestrator/         the orchestrator's working directory
  backups/              copies of config files taken before Agent Rishi overwrote them
  agent-config/         hooks you switched off on the Agents page (until you enable them)
  logs/runner.log       runner output
  deps/                 Claude Code support, installed on demand
  cli-updates.json      what the agent CLI update check found last
  quarantine/           damaged checkpoint refs set aside after an unclean stop (never deleted)
  app/<version>/        Agent Rishi versions installed by one-click updates
  app/current.json      which installed version `agent-rishi` starts
```

Two copies can run side by side with different homes and ports, for example `agent-rishi --home ~/.agent-rishi-test --port 4400`.

A minimal `.agent-rishi/project.json`:

```json
{
  "setup": ["pnpm install"],
  "devServer": { "command": "pnpm dev", "port": 5173 },
  "checks": ["pnpm typecheck", { "command": "pnpm test", "timeoutSec": 900 }]
}
```

With `checks`, sessions can **keep going until checks pass**: after each turn Agent Rishi runs them in the session's worktree and sends failures back to the agent, up to a round cap.

## CLI reference

```
agent-rishi [options]      Start Agent Rishi and open it in the browser
agent-rishi doctor         Check the installation (--install: add Claude Code support now)
agent-rishi update         Install the latest version and switch to it (--rollback: go back)
agent-rishi stop           Stop the server and the runner
agent-rishi password       Set the network access password (--generate: make one up)
agent-rishi network on|off Let phones on your network open Agent Rishi, or stop it
agent-rishi runner-link    Connect stdin/stdout to the runner in --home (run by the server
                       inside a sandbox; stdout carries only protocol frames)
                       (--start: start that runner first when it isn't running,
                       with --backend wsl|ssh: on a WSL or SSH target)

Options:
  --port <n>     Port to listen on (default 4317)
  --home <dir>   Data directory (default ~/.agent-rishi, or AGENT_RISHI_HOME)
  --no-open      Do not open the browser
  -v, --version  Print the version
  -h, --help     Show this help
```

- Running `agent-rishi` while it's already running prints the URL and opens it again.
- Before it trusts a server on the port, or stops one, the command has it prove that it knows the install token. When the answer isn't clear, it says so and changes nothing.
- **Ctrl+C** stops the server; agents keep running in the runner. `agent-rishi stop` stops both.
- `agent-rishi doctor` exits non-zero when Agent Rishi can't run a session, and prints the one command that fixes each problem.
- Claude Code support (the Claude Agent SDK) isn't part of the package: it installs from npm into `~/.agent-rishi/deps/` the first time it's needed, or with `agent-rishi doctor --install`.

Environment variables: `AGENT_RISHI_HOME` (data directory), `AGENT_RISHI_DEBUG=1` (server log lines in the terminal), `AGENT_RISHI_SHELL` (terminal shell; PowerShell on Windows, `$SHELL` elsewhere), `AGENT_RISHI_GITHUB_SYNC=0` (turn GitHub polling off).

## Updating

How Agent Rishi updates depends on how you run it:

- **The desktop app** updates itself from its edition's GitHub Releases, with a banner that offers the new version. See [The desktop app](desktop.md#updates).
- **A checkout** updates from git: `git pull`, `pnpm install` and `pnpm build`, then restart it. `agent-rishi update` says the same.

### Self-update from npm (off)

> There is no npm package of Agent Rishi, so this part is switched off: the banner never shows for a checkout. This section describes the machinery the code still contains.

Agent Rishi checks npm for a new version when it starts and every 6 hours (only the package name is sent; turn it off under **Settings > General > Updates**). When one is out, a banner says so: **What's new** shows the release notes, **Update now** installs it and restarts Agent Rishi, and the page reconnects on its own. Running agents are drained and resumed, the same as after any runner restart.

- **How it works.** New versions install side by side into `~/.agent-rishi/app/<version>/`, and `~/.agent-rishi/app/current.json` names the one to run. Whatever `agent-rishi` you start (`agent-rishi`, a global install) checks that file first and runs the newer installed version in its place, so there's nothing to reinstall by hand. The previous version is kept for rollback.
- **Install automatically.** Set **Updates** to *Install automatically* to download new versions in the background; they start the next time you open Agent Rishi (or right away with **Restart now**).
- **From the terminal.** `agent-rishi update` does the same as the button (and restarts a running Agent Rishi); `agent-rishi update --rollback` goes back to the previous version. `agent-rishi doctor` lists the installed versions and which one starts.
- **Roll back** from **Settings > About** as well.
- **If it can't restart itself** (for example when started some other way), the banner says "Update installed, restart Agent Rishi to finish" with the command to run.
- **Running from source** (a clone of this repository) never switches versions: pull and rebuild (`git pull && pnpm install && pnpm build`).
- **Never install it from npm.** Agent Rishi isn't published there, so a package with its name is somebody else's. Self-update refuses the public npm registry for the same reason.

### Agent CLI updates

Under **Settings > Providers**, Agent Rishi checks installed agent CLIs once a day (and non-blockingly when you press **Refresh models**):

- **Sources.** Uses the official npm registry `dist-tags.latest` for Claude Code (`@anthropic-ai/claude-code`), Codex (`@openai/codex`), OpenCode (`@opencode/cli`) and Gemini CLI (`@google/gemini-cli`). Antigravity CLI and Cursor have no official npm feed, so their installed versions are shown without querying unofficial URLs. Only the package name is sent; offline or failed checks stay quiet.
- **Mode (`settings.providers.cliUpdates`).** *Tell me* (default) checks and shows newer versions and commands without updating. *Update by itself* also updates idle user-owned CLIs when no external process of that CLI is running. *Off* stops only the daily check, the Refresh-models background check, and automatic updates; **Check now** and **Update now** still work when you press them.
- **Ownership and commands.** Homebrew, system-managed paths (`/usr/bin`, `/snap`, `/nix/store`, `Program Files`, Chocolatey, winget, Scoop), and non-writable folders are reported with their manual command instead of updated. Writable npm global installs are recognized either by a path containing `node_modules/<pkg>/` or by an npm shim (`.cmd`, `.ps1`, or extensionless shell script) whose neighbouring `node_modules/<pkg>/package.json` (or `<prefix>/lib/node_modules/<pkg>/package.json` for POSIX `bin/` prefixes) declares the exact expected package name; they use `npm install -g <pkg>@<version>` (supporting rollback). Recognized standalone/native installer folders run the CLI's own updater only after confirming the subcommand exists via `--help`:
  - **Claude Code:** `~/.local/bin`, `~/.local/share/claude` (Windows, macOS, Linux), and legacy `~/.claude/local` (macOS, Linux).
  - **Codex:** `$CODEX_HOME/packages/standalone` (all platforms; default `~/.codex/packages/standalone`), `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin` (Windows), and `~/.local/bin` (macOS, Linux).
  - **OpenCode:** `~/.opencode/bin` (Windows, macOS, Linux).
  - **Antigravity CLI:** `%LOCALAPPDATA%\agy\bin` (Windows) and `~/.local/bin` (macOS, Linux).
  - **Grok Build (formerly Cursor):** `~/.grok/bin` (all platforms), `%LOCALAPPDATA%\cursor-agent` (Windows), `~/.local/bin` and `~/.local/share/cursor-agent` (macOS, Linux).
  - **Gemini CLI:** npm (`@google/gemini-cli`) and Homebrew (`gemini-cli`) only; no standalone installer is documented.
  Unrecognized installer layouts are report-only and show both the file found and why it was left alone.
- **Safety and recovery.** Only one CLI updates at a time, only while no session, opening session, utility job, or model refresh uses it. One shared deadline (10 minutes) covers the update command (up to 4 minutes), detection and model checks, an optional rollback command (up to 4 minutes), and post-rollback checks, and the server waits slightly longer (10 minutes 30 seconds) so it never clears `inProgress` while the runner is still working. After an update, caches are cleared and detection + model refresh run. Rollback (npm installs only) and the skip-list apply only when the new version is proven broken (won't start, no usable version, or explicitly signed out when it was signed in before). Network, timeout, rate-limit or usage-limit failures keep the new version as *unverified* and check again later. State lives in `~/.agent-rishi/cli-updates.json`; if an update is interrupted (including Agent Rishi stopping), the next startup re-detects what is actually installed.
- **WSL and SSH targets.** Connected WSL and SSH targets report their installed CLI versions on each provider row; they are never updated automatically.
- **Agents cannot trigger updates.** CLI update endpoints are UI-only and never exposed as MCP tools.


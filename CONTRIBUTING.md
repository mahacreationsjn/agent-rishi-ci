# Contributing to Agent Rishi

Thanks for helping. Agent Rishi is plain TypeScript in a pnpm workspace, and most of it is written with coding agents, so the conventions below favour mainstream patterns that any agent (or person) can follow.

**Before changing behaviour, read the relevant sections of [docs/DESIGN.md](docs/DESIGN.md).** It is the locked design and the source of truth; anything in its "Locked decisions" table needs a design discussion (open an issue) first. [AGENTS.md](AGENTS.md) is the short version for coding agents.

## Development setup

You need **Node.js 24+**, **git**, and **pnpm 10** (`corepack enable` gives you the pinned version).

```sh
git clone https://github.com/sventkrtl/agent-rishi.git
cd agent-rishi
pnpm install
pnpm dev
```

`pnpm dev` starts the server on `127.0.0.1:4318` (data in `.agent-rishi-dev/`, the scripted **Fake** provider enabled) and the Vite dev server on <http://localhost:5173>. Open the Vite URL; its proxy adds the dev install token for you.

To work on the UI with no server at all:

```sh
VITE_AGENT_RISHI_MOCK=1 pnpm --filter @agent-rishi/web dev
```

That runs the web app against an in-memory mock client (development only; builds always talk to a real server).

To try the built CLI exactly as users get it:

```sh
pnpm build
node apps/cli/dist/cli.js --home .agent-rishi-try --port 4400
node apps/cli/dist/cli.js doctor --home .agent-rishi-try
```

## Layout

```
apps/
  server/     Hono server: security, SQLite event log + projections (Drizzle), UI WebSocket,
              orchestration, MCP tools, automations, factory, GitHub sync
  runner/     Runner process: provider sessions, event journal, terminals, browser, git
  web/        React 19 + Vite SPA (Tailwind v4, shadcn/ui, TanStack Router + Query, Zustand)
  cli/        The published `agent-rishi` package: CLI entry, bundles server + runner + web
packages/
  contracts/  zod schemas for everything that crosses a boundary
  providers/  Provider adapters (Claude, Codex, Fake, Replay) and image engines
editions/
  solo/       Agent Rishi Solo (Windows, Linux); apps/ and packages/ never import an edition
  enterprise/ Agent Rishi Enterprise (Linux); see editions/README.md
docs/         User docs, DESIGN.md and foundation.md
changes/      Changelog fragments for the next release (see changes/README.md)
```

Package READMEs go deeper: [apps/server](apps/server/README.md), [packages/providers](packages/providers/README.md), [the runner's browser engine](apps/runner/src/browser/README.md).

## Commands

| Command | What it does |
|---|---|
| `pnpm install` | Install the workspace |
| `pnpm dev` | Server on 127.0.0.1:4318 (Fake provider on) + Vite on http://localhost:5173 |
| `pnpm build` | Build the web app, then bundle `apps/cli/dist` |
| `pnpm typecheck` | `tsc --noEmit` in every package |
| `pnpm lint` | Biome check |
| `pnpm format` | Biome fix + format |
| `pnpm test` | Vitest, the fast suites (what CI and the release run) |
| `pnpm test:slow` | The real-browser and real-process suites (Chromium, terminals, detached runners); not in CI |
| `pnpm e2e` | Build the web app, then Playwright against a real server + runner with an isolated home and the Fake provider; not in CI |
| `pnpm db:generate` | Generate a Drizzle migration after editing `apps/server/src/db/schema-*.ts`. If `main` gained a migration since you generated yours, delete your migration's folder after rebasing and generate it again, so the migrations stay one chain (`pnpm test` checks it) |

Before you push: **`pnpm typecheck && pnpm lint && pnpm test`** must pass. CI runs the same, side by side: **Build and install on Linux** (which also packs the npm tarball, installs it, runs `agent-rishi doctor` and starts it to check the API and the web UI are served), **Tests on Linux** in two parts and, on public repositories, **Build and install on Windows** (`node scripts/verify.mjs --keep-going --skip test`) and **Tests on Windows** in four parts. Each test file runs in exactly one part (`pnpm test --shard=1/4`). Pull requests that only touch documentation skip them all. The **CI result** check sums them up and passes when a check was skipped only for documentation-only changes or, for Windows, in a private repository. The slow suites, the Playwright e2e suite and the desktop smoke test aren't part of CI; run them when you work in those areas. The release workflow builds and checks the desktop installers on Windows, macOS and Linux.

## Conventions

- **Contracts first.** Any new message, event, entity or setting goes into `packages/contracts` (with JSDoc and a round-trip test) before it is used. Validate at boundaries with the shared schemas.
- **Plain TypeScript**, strict, ESM. No Effect and no clever abstractions.
- **Small modules.** Keep files under roughly 400 lines; split by concern.
- **Honest capabilities.** UI and orchestration read `ProviderCapabilities`; never branch on a provider id.
- **Events are append-only.** Projections are written in the same transaction as their event (`apps/server/src/events/`), so they can be rebuilt from the log.
- **Security.** Server and runner bind 127.0.0.1 only; every request needs the install token; never log or persist tokens, and never write them into transcripts.
- **Describe Agent Rishi on its own terms.** Don't mention other harnesses or products as inspiration or comparison anywhere: code, comments, docs or commits.
- **Generated files** (don't edit by hand): `apps/server/drizzle/` (drizzle-kit migrations), `apps/web/src/components/ui/` (shadcn; add components with `pnpm dlx shadcn@latest add <name>` from `apps/web`), and `packages/providers/src/codex/protocol/` (generated from the installed Codex).

### Commits and pull requests

- [Conventional commits](https://www.conventionalcommits.org/): `feat(server): ...`, `fix(runner): ...`, `docs: ...`, `chore: ...`. One logical change per commit.
- Keep pull requests focused, describe the behaviour change and how you tested it, and include screenshots for UI changes.
- **Changelog notes go in `changes/`, not in `CHANGELOG.md`.** A user-facing change adds its own file, `changes/<issue>-<slug>.md`, with front matter naming its section and one or more bullets:

  ```md
  ---
  section: fixed
  ---

  - **A bold lead.** What changed, written for people who use Agent Rishi.
  ```

  The section is one of `added`, `changed`, `deprecated`, `removed`, `fixed` or `security`. Every pull request writes its own file, so they never conflict on the changelog; the release assembles them. Docs-only and internal changes need no note. `pnpm test` checks the format; see [changes/README.md](changes/README.md).

## Testing

- **Keep tests lean.** Add a Vitest unit test (in the package's `test/` folder) when logic is easy to get wrong and costly when wrong: security checks, contracts, migrations, parsers, anything that can lose data. Skip end-to-end and real-browser tests for features unless they're asked for, and keep `pnpm test` fast and deterministic.
- **Use the Fake provider** (scripted and deterministic) or the **Replay** provider (recorded sessions) in tests, never live agent turns.
- Server tests run the runner without the real Claude and Codex adapters (`AGENT_RISHI_BUILTIN_PROVIDERS=0`), so they never reach a live agent. GitHub is faked behind Octokit's `fetch` (`apps/server/test/support/fake-github.ts`).
- `pnpm test:slow` runs the suites that drive real processes (Chromium, terminals, detached runners), one file at a time so a loaded machine can't starve their waits.
- **End to end:** `pnpm e2e`. On the first run install the browser with `pnpm --filter @agent-rishi/web exec playwright install chromium`.

### Live tests (opt in, small real cost)

Live tests use your real Claude Code, Codex, OpenCode and Grok Build logins, so they are skipped unless `AGENT_RISHI_LIVE=1` is set. The `test:live` scripts set it for you:

```sh
pnpm --filter @agent-rishi/providers test:live    # adapter smoke tests against the installed CLIs
pnpm --filter @agent-rishi/server test:live       # real sessions through server + runner + MCP
```

Some suites need an extra switch because they create real GitHub repositories or run longer multi-file work:

```sh
AGENT_RISHI_LIVE=1 AGENT_RISHI_LIVE_GITHUB=1    pnpm --filter @agent-rishi/server test:live -- github
AGENT_RISHI_LIVE=1 AGENT_RISHI_LIVE_FACTORY=1   pnpm --filter @agent-rishi/server test:live -- factory
AGENT_RISHI_LIVE=1 AGENT_RISHI_LIVE_GROK_LONG=1 pnpm --filter @agent-rishi/providers exec vitest run test/live/grok.live.test.ts
```

They create a private `agent-rishi-sandbox-*` / `agent-rishi-factory-sandbox-*` repository and delete it afterwards when your `gh` token has the `delete_repo` scope. `AGENT_RISHI_LIVE_CLAUDE_MODEL`, `AGENT_RISHI_LIVE_CODEX_MODEL`, `AGENT_RISHI_LIVE_OPENCODE_MODEL` and `AGENT_RISHI_LIVE_GROK_MODEL` choose the models (Claude defaults to `haiku`).

To re-record the Replay fixtures or regenerate the Codex protocol types, see [packages/providers/README.md](packages/providers/README.md).

## Releasing (maintainers)

### From your machine (while hosted CI is unavailable)

Before releasing, run `pnpm verify`: it runs the CI checks locally. Then, on an up-to-date `main` with a clean tree, run:

```sh
node scripts/release/local-release.mjs patch --dry-run   # check, verify and build; change nothing
node scripts/release/local-release.mjs patch             # release (minor / major likewise)
```

A release does these steps in order:

1. **Checks.** It must be on `main`, with a clean tree, even with `origin/main`. The tag must be free and `gh` signed in. On Windows, the checkout's paths must be short enough for NSIS (use a short folder such as `C:\src\agent-rishi`).
2. **Verify and bump.** It runs `pnpm verify`, then `bump-version.mjs`, and commits `chore(release): X.Y.Z`.
3. **Build.** It builds this OS's installers and writes `SHA256SUMS-<os>.txt`.
4. **Publish to GitHub.** It tags `vX.Y.Z`, pushes `main` and the tag, and creates a GitHub Release with the installers, `latest*.yml` and checksums.

The release is created as a **draft** (visible only to repository members). Publish it on GitHub when ready, or pass `--publish`. If the build fails, the release commit is undone. Nothing goes to npm.

To add another OS's installers to the same release (for example Linux after Windows), check out the tag on that machine and run `node scripts/release/local-release.mjs --upload-only vX.Y.Z`.

Releases are unsigned unless signing certificates are configured (see `apps/desktop/electron-builder.config.mjs`). In a **private** repository, the desktop app can't fetch updates from GitHub Releases without a token: install new versions by hand there.

### With the Release workflow

The published package is `apps/cli` (`agent-rishi` on npm). Run **Actions › Release › Run workflow** on `main` and pick **patch**, **minor** or **major**. The workflow runs `scripts/release/bump-version.mjs`, which bumps the version in `apps/cli/package.json`, `apps/desktop/package.json` and `SOURCE_VERSION` in `packages/contracts/src/version.ts` (a test keeps them in sync), assembles the fragments in `changes/` into the new version's section of [CHANGELOG.md](CHANGELOG.md) and deletes them. Once the checks and the build pass, it commits `chore(release): X.Y.Z`, tags it, publishes with provenance and creates a GitHub Release. **dry-run** builds and packs without releasing. `pnpm changelog:preview` prints the changelog section the next release would add, without changing anything. To release by hand, run `node scripts/release/bump-version.mjs <patch|minor|major>`, commit what it changed and staged, then tag and push `vX.Y.Z`. Packing copies the root README into the package (`apps/cli/scripts/copy-readme.mjs`).

## Reporting security issues

Please don't open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).

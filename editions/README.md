# Editions

Agent Rishi ships as two editions built from this one repository ([docs/foundation.md](../docs/foundation.md) §1):

| Edition | Folder | For | Platforms |
|---|---|---|---|
| **Solo** | [`solo/`](solo) | One person runs a whole company, technical and business work, with virtual agent teams | Windows, Linux |
| **Enterprise** | [`enterprise/`](enterprise) | Each department head runs their own virtual team for technical work, with the models the company allows | Linux |

Everything else (`apps/*`, `packages/*`) is the **Foundation** both editions share.

## Rules

1. **The Foundation never imports an edition.** `biome check` (`pnpm lint`) refuses an import of `@agent-rishi/edition-*` from `apps/` or `packages/`.
2. **Edition-specific code lives here only.** The Foundation has no `if (edition === …)`. An edition describes itself with an `EditionConfig` (`packages/contracts/src/edition.ts`) and supplies its own templates, profiles, screens and branding.
3. **Every change is checked against both editions.** Their tests run with `pnpm test`, like every other package.

## Build installers locally

```sh
pnpm release patch --edition solo --dry-run
pnpm release patch --edition enterprise --dry-run
```

Run the command on the target OS. Solo produces NSIS on Windows and AppImage plus deb on Linux. Enterprise produces Linux preview installers. The command validates the host against the edition config, runs `pnpm verify` and builds at the checked-out version. Each edition has its own files and SHA256 checksums under `apps/desktop/release-editions/<edition>/<platform>/`. Use `--skip-verify` after running the full verification yourself.

Preview installs default to `~/.agent-rishi-solo` and `~/.agent-rishi-enterprise` respectively. Install newer previews manually. GitHub publishing, automatic updates and desktop link registration for editions are planned separately in F16.

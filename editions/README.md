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

## Prepare and publish a release

The two editions share the version in the source repo. Configure the public distribution repositories defined in each edition config. The defaults are `sventkrtl/agent-rishi-solo-releases` and `sventkrtl/agent-rishi-enterprise-releases`. Initialize each with a default branch. Create an environment named `edition-release` in the source repository (Settings > Environments) with **required reviewers** and deployments limited to the tags `solo-v*` and `enterprise-v*`. Put the secrets there, not in the repository's Actions secrets, which any workflow of any pushed tag can read: `EDITION_RELEASE_TOKEN`, with Contents write access to those distribution repositories, and for optional Windows signing `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD`. A release then waits for a reviewer, and only a commit on `main` is built.

From a clean, current `main`, run one of the following.

```sh
pnpm release patch --edition solo
pnpm release patch --edition enterprise
```

The command verifies the tree, bumps the shared version and atomically pushes the version commit with an edition tag such as `solo-v0.8.1`. The Edition Release workflow builds the supported platforms and verifies that the complete set of installers, update manifests, and checksums is present before creating a draft `v0.8.1` in that edition's repository. Once that job is green, publish the draft from GitHub. If a job failed while uploading a draft, inspect the draft and remove the incomplete draft before rerunning. Re-run the tag's workflow for a build failure. If the local push result is unknown, check origin and use the retry command printed by the release script. The source tag and release notes identify the exact source revision.

Release builds look for updates only in their edition's distribution repository. Use ordinary stable releases there. Local previews install updates manually. Both use the separate data folders `~/.agent-rishi-solo` and `~/.agent-rishi-enterprise` and open links using `agent-rishi-solo://` and `agent-rishi-enterprise://`. Settings › About shows the edition and can copy its desktop link.

## Identify the Windows Solo installation

Download the [Windows Solo installer](https://github.com/sventkrtl/agent-rishi-solo-releases/releases/latest) from Solo Releases. Open **Agent Rishi Solo** from the Start menu and confirm **Settings › About** shows **Agent Rishi Solo**. Settings includes Vault, Connections, Models and Video generation.

The standalone Windows app has its own Start menu entry, update source and data folder. If both entries show the same version, use the edition name in About to identify Solo. Solo starts with its own data folder and first-run setup on a new installation.

## Set up a department on Enterprise

Provision one Enterprise install per department workspace. The operating system administrator installs a [model profile](../docs/foundation.md#5-capabilities-and-model-profiles) at `/etc/agent-rishi/department.yaml` and grants the desktop user's account read access. Keep both the directory and the profile owned by root with group and other writes disabled, for example modes `0755` and `0644`. Use a regular directory and file. Settings › Models shows the profile and its YAML. Enterprise uses only the profile supplied there, including when it is missing or has an error, in which case model calls are denied. Changes to the administrator's file take effect on the next policy read.

A rule for a connection must say where it goes, because its name is what the user typed. Without `baseUrl`, a `connection:<name>` rule matches nothing, and a provider such as `openai` matches only connections to the provider's own address:

```yaml
version: 1
name: Department
allow:
  code-agent:
    - source: connection:Company gateway
      baseUrl: https://llm.example.com/v1
      models: ["*"]
```

Solo includes the Business priorities review automation template. Enterprise includes Department delivery review. In either edition, add the template from Automations when you need it. Both run manually with read-only autonomy.

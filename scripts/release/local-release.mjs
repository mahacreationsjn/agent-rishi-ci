#!/usr/bin/env node
/**
 * Release Agent Rishi from a maintainer's machine, without hosted CI:
 *
 *   node scripts/release/local-release.mjs <patch|minor|major> [options]
 *
 *   --dry-run        check, verify and build the installer at the current version; change,
 *                    commit, tag and upload nothing, and print what a release would do
 *   --edition ID     with --dry-run, build a preview on this supported host
 *                    otherwise, bump and tag the source for the hosted edition release workflow
 *   --skip-verify    don't run `pnpm verify` first (only after running it yourself)
 *   --publish        publish the GitHub Release; by default it is created as a draft that only
 *                    repository members see, to be published from GitHub when ready
 *   --upload-only vX.Y.Z
 *                    build this machine's installers for an existing release and add them
 *                    (e.g. Linux after the Windows release); no version change, no tag
 *
 * A release: checks (on main, clean, up to date, tag free, `gh` signed in, Windows paths short
 * enough for NSIS) → `pnpm verify` → bump-version.mjs (versions + CHANGELOG from changes/) →
 * `chore(release): X.Y.Z` commit → build and package this OS's installers → SHA256SUMS →
 * tag vX.Y.Z → push main and the tag → GitHub Release with the installers, update metadata
 * and checksums. If the build fails, the release commit is undone (the tree was clean, so
 * nothing else is lost). Nothing is published to npm.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BUMPS, bumpRepository, nextVersion, today } from "./bump-version.mjs";
import {
  editionInstallers,
  editionOutput,
  editionRepository,
  loadEdition,
} from "./edition-build.mjs";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const WIN = process.platform === "win32";
const RELEASE_DIR = join(ROOT, "apps", "desktop", "release");

/** Parse the command line. Throws on a mistake, before anything runs. */
export function parseReleaseArgs(argv) {
  const opts = {
    bump: null,
    dryRun: argv.includes("--dry-run"),
    skipVerify: argv.includes("--skip-verify"),
    publish: argv.includes("--publish"),
    uploadOnly: null,
    edition: null,
  };
  const known = new Set(["--dry-run", "--skip-verify", "--publish", "--upload-only"]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--edition") {
      const id = argv[++i];
      if (!id || id.startsWith("--")) throw new Error("--edition needs an ID");
      if (opts.edition) throw new Error("--edition may only be specified once");
      opts.edition = id;
    } else if (arg === "--upload-only") {
      const tag = argv[++i];
      if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag)) {
        throw new Error("--upload-only needs a tag like v0.7.14");
      }
      opts.uploadOnly = tag;
    } else if (arg.startsWith("--")) {
      if (!known.has(arg)) throw new Error(`Unknown option ${arg}`);
    } else if (opts.bump === null) {
      if (!BUMPS.includes(arg)) throw new Error(`Expected ${BUMPS.join(", ")}, got "${arg}"`);
      opts.bump = arg;
    } else {
      throw new Error(`Unexpected argument "${arg}"`);
    }
  }
  if (opts.edition && (opts.uploadOnly || opts.publish)) {
    throw new Error("Edition publishing uses the workflow draft and takes a version bump");
  }
  if (opts.uploadOnly && opts.dryRun) throw new Error("--upload-only can't --dry-run");
  if (opts.uploadOnly && opts.bump) throw new Error("--upload-only takes no bump");
  if (opts.uploadOnly && opts.publish) throw new Error("--upload-only can't --publish");
  if (!opts.uploadOnly && !opts.bump) {
    throw new Error(
      `Usage: local-release.mjs <${BUMPS.join("|")}> [--dry-run] [--publish] [--edition <id>]`,
    );
  }
  return opts;
}

/** The `## [version]` section of CHANGELOG.md, without its heading: the release notes. */
export function changelogSection(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
  if (start === -1) throw new Error(`CHANGELOG.md has no section for ${version}`);
  const end = lines.findIndex((l, i) => i > start && /^## \[/.test(l));
  return lines
    .slice(start + 1, end === -1 ? undefined : end)
    .join("\n")
    .trim();
}

/**
 * The files of `release/` a GitHub Release carries for `version`: installers, blockmaps and the
 * updater's `latest*.yml`. Not the unpacked folders, `builder-debug.yml` or stale versions.
 */
export function releaseArtifacts(files, version) {
  const v = version.replaceAll(".", "\\.");
  const installer = new RegExp(
    `^(Agent Rishi-Setup-${v}\\.exe|Agent Rishi-${v}-[\\w]+\\.(dmg|zip|AppImage)|agent_rishi_${v}_[\\w]+\\.deb)(\\.blockmap)?$`,
  );
  return files.filter((f) => installer.test(f) || /^latest(-[\w]+)?\.yml$/.test(f)).sort();
}

/**
 * The name a release file is uploaded under. GitHub turns spaces in asset names into dots, but
 * the updater's `latest*.yml` names the installer with dashes (`Agent-Rishi-Setup-X.Y.Z.exe`),
 * so files are renamed to that before upload and the two agree.
 */
export function assetName(file) {
  return file.replaceAll(" ", "-");
}

/** `SHA256SUMS` text for `files` in `dir`, in the `sha256sum` format. */
export function sha256sums(dir, files) {
  return files
    .map(
      (f) =>
        `${createHash("sha256")
          .update(readFileSync(join(dir, f)))
          .digest("hex")}  ${f}`,
    )
    .join("\n")
    .concat("\n");
}

/** Problems that stop a release, from the repository's state. Empty when it may go ahead. */
export function preflightProblems(state) {
  const problems = [];
  if (state.branch !== "main") problems.push(`on branch "${state.branch}", not main`);
  if (state.dirty) problems.push(DIRTY);
  if (state.behind > 0) problems.push(`main is ${state.behind} commit(s) behind origin/main`);
  if (state.ahead > 0) problems.push(`main has ${state.ahead} unpushed commit(s)`);
  if (state.tagExists) problems.push(`tag ${state.tag} already exists`);
  if (!state.ghSignedIn) problems.push("`gh` is not signed in (run `gh auth login`)");
  if (state.nsisProblem) problems.push(state.nsisProblem);
  return problems;
}

const DIRTY = "the working tree has uncommitted changes";

/** What changed since `checked` (the commit the release was checked at). Empty when nothing did. */
export function movedProblems(checked, now) {
  const problems = [];
  if (now.head !== checked) problems.push(`HEAD moved from ${checked} to ${now.head}`);
  if (now.dirty) problems.push(DIRTY);
  return problems;
}

/** Why installers built from this tree aren't those of the release `tag`. Empty when they are. */
export function uploadProblems({ tag, head, tagged, dirty }) {
  const problems = [];
  if (!tagged) problems.push(`origin has no tag ${tag}`);
  else if (head !== tagged) problems.push(`HEAD is ${head}, not ${tag} (${tagged})`);
  if (dirty) problems.push(DIRTY);
  return problems;
}

const treeState = () => ({
  head: git("rev-parse", "HEAD"),
  dirty: git("status", "--porcelain") !== "",
});

/** Stop when the tree isn't what was checked any more: a release is built from nothing else. */
function assertUnmoved(checked, when) {
  const problems = movedProblems(checked, treeState());
  if (problems.length)
    throw new Error(
      `The tree changed ${when}, so nothing was released:\n  - ${problems.join("\n  - ")}`,
    );
}

/** The commit `tag` names on origin; empty without one. */
function taggedCommit(tag) {
  const ref = `refs/tags/${tag}`;
  const refs = new Map(
    git("ls-remote", "origin", ref, `${ref}^{}`)
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t").reverse()),
  );
  return refs.get(`${ref}^{}`) ?? refs.get(ref) ?? "";
}

function git(...args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
}

/** Run a command (`.cmd` shims such as pnpm go through the shell on Windows). */
function run(cmd, args, opts = {}) {
  console.log(`\n$ ${[cmd, ...args].join(" ")}`);
  const quote = (a) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : `"${a.replaceAll('"', '\\"')}"`);
  const result = WIN
    ? spawnSync([cmd, ...args].map(quote).join(" "), {
        cwd: ROOT,
        stdio: "inherit",
        shell: true,
        ...opts,
      })
    : spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit", ...opts });
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed`);
}

async function nsisProblem() {
  if (!WIN) return null;
  const { assertNsisPathsFit } = await import(
    new URL("../../apps/desktop/scripts/nsis-paths.mjs", import.meta.url).href
  );
  try {
    assertNsisPathsFit(join(ROOT, "apps", "desktop", "package.json"));
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function readState(tag, localInstaller = true) {
  git("fetch", "--quiet", "origin", "main", "--tags");
  const [behind, ahead] = git("rev-list", "--left-right", "--count", "origin/main...HEAD")
    .split(/\s+/)
    .map(Number);
  const gh = spawnSync("gh", ["auth", "status"], { encoding: "utf8", shell: WIN });
  return {
    branch: git("branch", "--show-current"),
    dirty: git("status", "--porcelain") !== "",
    behind,
    ahead,
    tag,
    tagExists: tag ? git("tag", "--list", tag) !== "" : false,
    ghSignedIn: gh.status === 0,
    nsisProblem: localInstaller ? await nsisProblem() : null,
  };
}

/** Build this OS's installers into apps/desktop/release; returns the files to upload. */
function buildInstallers(version, edition = null) {
  const dir = edition ? join(ROOT, "apps", "desktop", editionOutput(edition)) : RELEASE_DIR;
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  run("pnpm", ["build"]);
  // Straight to the script: through `pnpm ... package --` the `--` reaches its strict parseArgs.
  run(
    "node",
    ["scripts/package.mjs", "--publish", "never", ...(edition ? ["--edition", edition.id] : [])],
    { cwd: join(ROOT, "apps", "desktop") },
  );
  const entries = readdirSync(dir);
  const files = edition
    ? editionInstallers(entries, edition)
    : releaseArtifacts(entries, version).map((file) => {
        const name = assetName(file);
        if (name !== file) renameSync(join(dir, file), join(dir, name));
        return name;
      });
  if (!files.some((file) => !file.endsWith(".yml") && !file.endsWith(".blockmap"))) {
    throw new Error(`no installer for ${version} in ${dir}`);
  }
  const sums = `SHA256SUMS-${process.platform}.txt`;
  writeFileSync(join(dir, sums), sha256sums(dir, files));
  return [...files, sums];
}

function commitRelease(version, bumped) {
  if (bumped.fragments.length)
    git("rm", "--cached", "--quiet", "--ignore-unmatch", "--", ...bumped.fragments);
  git(
    "add",
    "apps/cli/package.json",
    "apps/desktop/package.json",
    "packages/contracts/src/version.ts",
    "CHANGELOG.md",
  );
  git("commit", "--quiet", "-m", `chore(release): ${version}`);
}

/**
 * An atomic push can succeed on the remote even when the local connection reports a failure.
 * Restore the pre-bump revision only after checking that the release did not reach origin.
 */
function pushEditionRelease(before, tag, name, version) {
  const commit = git("rev-parse", "HEAD");
  const ref = `refs/tags/${tag}`;
  const push = ["push", "--atomic", "origin", "HEAD:main", ref];
  let authoredTag;
  try {
    git("tag", "-a", tag, "-m", `${name} ${version}`);
    authoredTag = git("rev-parse", ref);
  } catch (error) {
    git("reset", "--keep", before);
    throw error;
  }
  try {
    run("git", push);
  } catch {
    const recovery = `The local release commit and tag were kept. Check origin, then retry: git ${push.join(" ")}.`;
    let refs;
    try {
      refs = new Map(
        git("ls-remote", "origin", "refs/heads/main", ref, `${ref}^{}`)
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split("\t").reverse()),
      );
    } catch {
      throw new Error(`Could not determine the push result. ${recovery}`);
    }
    if (refs.get(ref) === authoredTag || refs.get(`${ref}^{}`) === commit) return;
    let remoteHasCommit = false;
    try {
      git("fetch", "--quiet", "--no-tags", "origin", "main");
      remoteHasCommit =
        spawnSync("git", ["merge-base", "--is-ancestor", commit, "FETCH_HEAD"], { cwd: ROOT })
          .status !== 1;
    } catch {
      throw new Error(`Could not determine the push result. ${recovery}`);
    }
    if (
      remoteHasCommit ||
      git("rev-parse", "HEAD") !== commit ||
      git("rev-parse", ref) !== authoredTag
    ) {
      throw new Error(`Could not safely undo the edition release. ${recovery}`);
    }
    try {
      git("reset", "--keep", before);
      git("update-ref", "-d", ref, authoredTag);
    } catch {
      throw new Error(
        "The push failed and local recovery was interrupted. Check git status and the edition tag before retrying.",
      );
    }
    throw new Error("The push failed. The local version bump and edition tag were undone.");
  }
}

async function main(argv) {
  const opts = parseReleaseArgs(argv);
  const current = JSON.parse(readFileSync(join(ROOT, "apps/cli/package.json"), "utf8")).version;

  if (opts.edition && opts.dryRun) {
    const edition = await loadEdition(opts.edition);
    const problem = await nsisProblem();
    if (problem) throw new Error(problem);
    if (!opts.skipVerify) run("pnpm", ["verify"]);
    const files = buildInstallers(current, edition);
    console.log(
      [
        "",
        `${edition.name} local installers built at ${current} in apps/desktop/${editionOutput(edition)}`,
        `Requested ${opts.bump} version: ${nextVersion(current, opts.bump)}`,
        ...files.map((file) => `  ${file}`),
      ].join("\n"),
    );
    return;
  }

  if (opts.uploadOnly) {
    const version = opts.uploadOnly.slice(1);
    if (version !== current) {
      throw new Error(`check out ${opts.uploadOnly} first (this tree is ${current})`);
    }
    const tag = opts.uploadOnly;
    const wrong = uploadProblems({ tag, tagged: taggedCommit(tag), ...treeState() });
    if (wrong.length)
      throw new Error(`Can't add installers to ${tag}:\n  - ${wrong.join("\n  - ")}`);
    const problem = await nsisProblem();
    if (problem) throw new Error(problem);
    const built = git("rev-parse", "HEAD");
    const files = buildInstallers(version);
    assertUnmoved(built, "during the build");
    run("gh", [
      "release",
      "upload",
      opts.uploadOnly,
      "--clobber",
      ...files.map((f) => join(RELEASE_DIR, f)),
    ]);
    console.log(`\nAdded ${files.length} file(s) to ${opts.uploadOnly}.`);
    return;
  }

  const version = nextVersion(current, opts.bump);
  const edition = opts.edition ? await loadEdition(opts.edition, null) : null;
  const tag = edition ? `${edition.id}-v${version}` : `v${version}`;
  const problems = preflightProblems(await readState(tag, !edition));
  if (problems.length && !opts.dryRun) {
    throw new Error(`Can't release ${tag}:\n  - ${problems.join("\n  - ")}`);
  }
  if (problems.length) console.warn(`Would refuse to release:\n  - ${problems.join("\n  - ")}`);
  if (edition) {
    const repository = editionRepository(edition);
    const info = JSON.parse(
      execFileSync("gh", ["repo", "view", repository, "--json", "visibility,defaultBranchRef"], {
        cwd: ROOT,
        encoding: "utf8",
      }),
    );
    if (info.visibility !== "PUBLIC" || !info.defaultBranchRef?.name) {
      throw new Error(`${repository} needs a public feed and a default branch`);
    }
  }
  const before = git("rev-parse", "HEAD");
  if (!opts.skipVerify) run("pnpm", ["verify"]);

  if (opts.dryRun) {
    const preview = bumpRepository(ROOT, opts.bump, today(), { dryRun: true });
    const files = buildInstallers(current);
    console.log(
      [
        "",
        `Dry run: nothing was changed, committed, tagged or uploaded.`,
        `A release would make ${tag} (from ${current}) with these notes:`,
        "",
        preview.notes,
        "",
        `It would upload (built here at ${current}; a release builds them at ${version}):`,
        ...files.map((f) => `  ${f}`),
        `as a ${opts.publish ? "published" : "draft"} GitHub Release.`,
      ].join("\n"),
    );
    return;
  }

  assertUnmoved(before, "during the checks");
  commitRelease(version, bumpRepository(ROOT, opts.bump, today()));
  if (edition) {
    pushEditionRelease(before, tag, edition.name, version);
    console.log(
      `The Edition Release workflow builds ${tag} and creates a draft in ${editionRepository(edition)}.`,
    );
    return;
  }
  let files;
  const released = git("rev-parse", "HEAD");
  try {
    files = buildInstallers(version);
    assertUnmoved(released, "during the build");
  } catch (error) {
    // Undoes the release commit; refused where somebody's changes since would be lost.
    git("reset", "--keep", before);
    throw new Error(
      `${error instanceof Error ? error.message : error}\nThe release commit was undone.`,
    );
  }
  git("tag", "-a", tag, "-m", `Agent Rishi ${version}`);
  run("git", ["push", "origin", "HEAD:main", tag]);
  const notes = join(RELEASE_DIR, "release-notes.md");
  writeFileSync(
    notes,
    `${changelogSection(readFileSync(join(ROOT, "CHANGELOG.md"), "utf8"), version)}\n`,
  );
  run("gh", [
    "release",
    "create",
    tag,
    "--title",
    `Agent Rishi ${version}`,
    "--notes-file",
    notes,
    ...(opts.publish ? [] : ["--draft"]),
    ...files.map((f) => join(RELEASE_DIR, f)),
  ]);
  console.log(
    `\nReleased ${tag}${opts.publish ? "" : " as a draft (publish it on GitHub when ready)"}.`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`\nlocal-release: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}

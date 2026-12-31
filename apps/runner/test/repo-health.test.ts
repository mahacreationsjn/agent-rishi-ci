import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCheckpoint } from "../src/git/checkpoints";
import { CHECKPOINT_FSYNC_ARGS } from "../src/git/exec";
import { classifyFetchError } from "../src/git/fetch-error";
import { checkRepoHealth } from "../src/git/health";
import { ProcessSupervisor } from "../src/process/supervisor";
import { prepareWorkspace } from "../src/workspace/worktree";
import { makeRepo, removeDir, sh, tempDir, write } from "./helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0).reverse()) removeDir(dir);
});

function clonedBehind() {
  const upstream = makeRepo();
  const clone = tempDir("agent-rishi-clone-");
  const home = tempDir("agent-rishi-home-");
  dirs.push(upstream, clone, home);
  sh(clone, "clone", "-q", upstream, ".");
  sh(clone, "config", "user.name", "Test");
  sh(clone, "config", "user.email", "test@example.com");
  write(upstream, "fresh.txt", "new upstream work\n");
  sh(upstream, "add", "-A");
  sh(upstream, "commit", "-q", "-m", "upstream");
  const ctx = { home, supervisor: new ProcessSupervisor(), emit: () => undefined };
  return { upstream, clone, home, ctx };
}

/** Snapshot every file under `.git` outside `refs/agent-rishi/` as relativePath -> bytes. */
function snapshotOutsideOwnRefs(repo: string): Map<string, Buffer> {
  const gitDir = join(repo, ".git");
  const out = new Map<string, Buffer>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const rel = relative(gitDir, full).replaceAll("\\", "/");
      if (rel === "refs/agent-rishi" || rel.startsWith("refs/agent-rishi/")) continue;
      // Ignore FETCH_HEAD which `git fetch` updates during a successful retry fetch.
      if (rel === "FETCH_HEAD" || rel.startsWith("refs/remotes/origin/")) continue;
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else out.set(rel, readFileSync(full));
    }
  };
  walk(gitDir);
  return out;
}

describe("repo health check and repair", () => {
  it("passes on a healthy repository and changes nothing", async () => {
    const { clone, home } = clonedBehind();
    await createCheckpoint(clone, "s1", 0);
    const before = snapshotOutsideOwnRefs(clone);
    const report = await checkRepoHealth(
      {
        name: "git.checkHealth",
        repoPath: clone,
        repair: true,
        quarantineDir: join(home, "quarantine", "git-refs"),
        fetchAfterRepair: true,
      },
      home,
    );
    expect(report.ok).toBe(true);
    expect(report.damagedOwnRefs).toEqual([]);
    expect(report.damagedUserItems).toEqual([]);
    expect(report.damagedWorktrees).toEqual([]);
    expect(report.fetchAfterRepair).toBe("not_run");
    expect(snapshotOutsideOwnRefs(clone)).toEqual(before);
  });

  it("moves an empty checkpoint ref aside (never deleted), leaves user state byte-for-byte intact, and retries fetch", async () => {
    const { clone, home } = clonedBehind();
    const refFile = join(clone, ".git", "refs", "agent-rishi", "checkpoints", "s1", "11");
    mkdirSync(join(refFile, ".."), { recursive: true });
    writeFileSync(refFile, "");

    const before = snapshotOutsideOwnRefs(clone);
    const repaired = await checkRepoHealth(
      {
        name: "git.checkHealth",
        repoPath: clone,
        repair: true,
        quarantineDir: join(home, "quarantine", "git-refs"),
        fetchAfterRepair: false,
      },
      home,
    );

    expect(repaired.ok).toBe(false);
    expect(repaired.damagedOwnRefs).toHaveLength(1);
    expect(repaired.damagedOwnRefs[0]?.reason).toBe("empty");
    expect(repaired.damagedOwnRefs[0]?.movedTo).toBeTruthy();
    expect(existsSync(refFile)).toBe(false);
    expect(existsSync(repaired.damagedOwnRefs[0]?.movedTo as string)).toBe(true);
    // Everything outside refs/agent-rishi/ is byte-for-byte identical after repair.
    expect(snapshotOutsideOwnRefs(clone)).toEqual(before);

    // Fetch now succeeds after the empty checkpoint ref was moved aside.
    expect(sh(clone, "fetch", "--prune", "--no-recurse-submodules", "origin")).toBeDefined();

    // Second start in a row sees nothing wrong.
    const second = await checkRepoHealth(
      {
        name: "git.checkHealth",
        repoPath: clone,
        repair: true,
        quarantineDir: join(home, "quarantine", "git-refs"),
        fetchAfterRepair: true,
      },
      home,
    );
    expect(second.ok).toBe(true);
    expect(second.damagedOwnRefs).toEqual([]);
    expect(second.damagedUserItems).toEqual([]);
  });

  it("moves a checkpoint ref pointing to a missing object aside and retries fetch", async () => {
    const { clone, home } = clonedBehind();
    const refFile = join(clone, ".git", "refs", "agent-rishi", "checkpoints", "s2", "4");
    mkdirSync(join(refFile, ".."), { recursive: true });
    writeFileSync(refFile, `${"deadbeef".repeat(5)}\n`);

    const report = await checkRepoHealth(
      {
        name: "git.checkHealth",
        repoPath: clone,
        repair: true,
        quarantineDir: join(home, "quarantine", "git-refs"),
        fetchAfterRepair: true,
      },
      home,
    );

    expect(report.damagedOwnRefs).toHaveLength(1);
    expect(report.damagedOwnRefs[0]?.reason).toBe("missing_object");
    expect(existsSync(refFile)).toBe(false);
    expect(existsSync(report.damagedOwnRefs[0]?.movedTo as string)).toBe(true);
    expect(report.fetchAfterRepair).toBe("ok");
  });

  it("reports a damaged user branch, tag, and empty index without touching any of them", async () => {
    const { clone, home } = clonedBehind();
    const badBranch = join(clone, ".git", "refs", "heads", "broken-branch");
    const badTag = join(clone, ".git", "refs", "tags", "v-broken");
    writeFileSync(badBranch, "");
    writeFileSync(badTag, `${"cafe".repeat(10)}\n`);
    writeFileSync(join(clone, ".git", "index"), "");

    const before = snapshotOutsideOwnRefs(clone);
    const report = await checkRepoHealth(
      {
        name: "git.checkHealth",
        repoPath: clone,
        repair: true,
        quarantineDir: join(home, "quarantine", "git-refs"),
        fetchAfterRepair: true,
      },
      home,
    );

    expect(report.ok).toBe(false);
    expect(report.damagedOwnRefs).toEqual([]);
    const names = report.damagedUserItems.map((i) => `${i.kind}:${i.name}`).sort();
    expect(names).toEqual([
      "branch:refs/heads/broken-branch",
      "index:.git/index",
      "tag:refs/tags/v-broken",
    ]);
    for (const item of report.damagedUserItems) {
      expect(item.inspectCommand.length).toBeGreaterThan(0);
    }
    // Every byte outside refs/agent-rishi/ stays identical.
    expect(snapshotOutsideOwnRefs(clone)).toEqual(before);
  });

  it("classifies offline vs damaged fetch errors and refuses new worktrees on damaged repos", async () => {
    expect(
      classifyFetchError(
        "fatal: bad object refs/agent-rishi/checkpoints/s1/11\nerror: did not send all necessary objects",
      ),
    ).toBe("damaged");
    expect(
      classifyFetchError(
        "fatal: unable to access 'https://example.com/repo.git/': Could not resolve host",
      ),
    ).toBe("offline");
    expect(
      classifyFetchError("fatal: '/no/such/path' does not appear to be a git repository"),
    ).toBe("offline");

    const { upstream, clone, ctx } = clonedBehind();
    sh(clone, "remote", "set-url", "origin", join(clone, "no-such-remote"));
    const offline = await prepareWorkspace(
      {
        name: "workspace.prepare",
        sessionId: "sess-offline-info",
        repoPath: clone,
        strategy: "worktree",
        baseRef: "main",
        fetch: true,
        setupCommands: [],
      },
      ctx,
    );
    expect(offline.fetchStatus).toBe("offline");
    expect(offline.fetchNote).toContain("Could not reach origin");
    expect(existsSync(join(offline.cwd, "fresh.txt"))).toBe(false);

    // Damaged ref blocks worktree creation instead of silently falling back.
    sh(clone, "remote", "set-url", "origin", upstream);
    const refFile = join(clone, ".git", "refs", "agent-rishi", "checkpoints", "s9", "1");
    mkdirSync(join(refFile, ".."), { recursive: true });
    writeFileSync(refFile, "");
    await expect(
      prepareWorkspace(
        {
          name: "workspace.prepare",
          sessionId: "sess-damaged",
          repoPath: clone,
          strategy: "worktree",
          baseRef: "main",
          fetch: true,
          setupCommands: [],
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: "repo_damaged" });
  });

  it("uses command-line core.fsync args without modifying the repository git config", async () => {
    const repo = makeRepo({ "a.txt": "hello\n" });
    dirs.push(repo);
    expect(CHECKPOINT_FSYNC_ARGS).toContain("core.fsync=loose-object,reference");
    const cp = await createCheckpoint(repo, "fsync-s1", 0);
    expect(cp.ref).toBe("refs/agent-rishi/checkpoints/fsync-s1/0");
    const localConfig = sh(repo, "config", "--local", "--list");
    expect(localConfig).not.toContain("core.fsync");
  });

  it("survives a hard kill mid-checkpoint write without damaging user refs", async () => {
    const repo = makeRepo({ "a.txt": "v0\n" });
    const home = tempDir("agent-rishi-home-");
    dirs.push(repo, home);
    const mainBefore = sh(repo, "rev-parse", "refs/heads/main");
    const headBefore = readFileSync(join(repo, ".git", "HEAD"));
    const indexBefore = readFileSync(join(repo, ".git", "index"));

    // Spawn a child node process that writes checkpoints in a tight loop, then SIGKILL it mid-write.
    const script = `
      const { execFileSync } = require("node:child_process");
      const { writeFileSync } = require("node:fs");
      const { join } = require("node:path");
      const repo = process.argv[1];
      const fsync = ["-c", "core.fsync=loose-object,reference", "-c", "core.fsyncMethod=fsync"];
      for (let i = 0; i < 40; i++) {
        writeFileSync(join(repo, "a.txt"), "v" + i + "\\n");
        const tree = execFileSync("git", [...fsync, "write-tree"], { cwd: repo, encoding: "utf8" }).trim();
        const commit = execFileSync("git", [...fsync, "commit-tree", tree, "-m", "cp " + i], { cwd: repo, encoding: "utf8" }).trim();
        process.stdout.write("tick:" + i + "\\n");
        execFileSync("git", [...fsync, "update-ref", "refs/agent-rishi/checkpoints/kill/" + i, commit], { cwd: repo });
      }
    `;
    const child = spawn(process.execPath, ["-e", script, repo], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    await new Promise<void>((resolve) => {
      let killed = false;
      child.stdout.on("data", (chunk: Buffer) => {
        if (!killed && chunk.toString("utf8").includes("tick:1")) {
          killed = true;
          child.kill("SIGKILL");
        }
      });
      child.once("close", () => resolve());
      setTimeout(() => {
        if (!killed) child.kill("SIGKILL");
        resolve();
      }, 10_000);
    });

    // After a hard kill, user state is untouched and health check repairs any damaged own ref.
    expect(sh(repo, "rev-parse", "refs/heads/main")).toBe(mainBefore);
    expect(readFileSync(join(repo, ".git", "HEAD"))).toEqual(headBefore);
    expect(readFileSync(join(repo, ".git", "index"))).toEqual(indexBefore);

    const report = await checkRepoHealth(
      {
        name: "git.checkHealth",
        repoPath: repo,
        repair: true,
        quarantineDir: join(home, "quarantine", "git-refs"),
      },
      home,
    );
    expect(report.damagedUserItems).toEqual([]);
    const fsck = spawnSync("git", ["fsck", "--connectivity-only"], {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(fsck.status).toBe(0);
  });
});

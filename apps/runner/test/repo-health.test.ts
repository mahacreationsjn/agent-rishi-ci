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

  it("ignores stale .lock files in user and Agent Rishi ref namespaces without touching them", async () => {
    const { clone, home } = clonedBehind();
    const clean = await checkRepoHealth(
      {
        name: "git.checkHealth",
        repoPath: clone,
        repair: false,
        quarantineDir: join(home, "quarantine", "git-refs"),
        fetchAfterRepair: false,
      },
      home,
    );

    const lockFiles = [
      { path: join(clone, ".git", "refs", "heads", "main.lock"), content: "" },
      { path: join(clone, ".git", "refs", "tags", "v1.lock"), content: "partial" },
      { path: join(clone, ".git", "refs", "remotes", "origin", "main.lock"), content: "" },
      {
        path: join(clone, ".git", "refs", "agent-rishi", "checkpoints", "s1", "0.lock"),
        content: "",
      },
      {
        path: join(clone, ".git", "refs", "agent-rishi", "checkpoints", "s1", "1.lock"),
        content: "dead",
      },
    ];
    for (const { path, content } of lockFiles) {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, content);
    }

    const before = snapshotOutsideOwnRefs(clone);
    for (const repair of [false, true]) {
      const report = await checkRepoHealth(
        {
          name: "git.checkHealth",
          repoPath: clone,
          repair,
          quarantineDir: join(home, "quarantine", "git-refs"),
          fetchAfterRepair: repair,
        },
        home,
      );

      expect({
        ok: report.ok,
        checkedRefs: report.checkedRefs,
        damagedOwnRefs: report.damagedOwnRefs,
        damagedUserItems: report.damagedUserItems,
        fetchAfterRepair: report.fetchAfterRepair,
      }).toEqual({
        ok: true,
        checkedRefs: clean.checkedRefs,
        damagedOwnRefs: [],
        damagedUserItems: [],
        fetchAfterRepair: "not_run",
      });
      for (const { path, content } of lockFiles) {
        expect(existsSync(path)).toBe(true);
        expect(readFileSync(path, "utf8")).toBe(content);
      }
      expect(snapshotOutsideOwnRefs(clone)).toEqual(before);
    }
  });

  it("still reports real damaged refs alongside stale .lock files", async () => {
    const { clone, home } = clonedBehind();
    const userLock = join(clone, ".git", "refs", "heads", "main.lock");
    const ownLock = join(clone, ".git", "refs", "agent-rishi", "checkpoints", "s1", "0.lock");
    const badBranch = join(clone, ".git", "refs", "heads", "broken-branch");
    const badOwnRef = join(clone, ".git", "refs", "agent-rishi", "checkpoints", "s1", "11");
    mkdirSync(join(ownLock, ".."), { recursive: true });
    writeFileSync(userLock, "");
    writeFileSync(ownLock, "partial");
    writeFileSync(badBranch, "");
    writeFileSync(badOwnRef, "");

    const report = await checkRepoHealth(
      {
        name: "git.checkHealth",
        repoPath: clone,
        repair: true,
        quarantineDir: join(home, "quarantine", "git-refs"),
        fetchAfterRepair: false,
      },
      home,
    );

    expect(report.ok).toBe(false);
    expect(
      report.damagedUserItems.map((i) => ({ kind: i.kind, name: i.name, reason: i.reason })),
    ).toEqual([{ kind: "branch", name: "refs/heads/broken-branch", reason: "empty" }]);
    expect(report.damagedOwnRefs.map((r) => ({ ref: r.ref, reason: r.reason }))).toEqual([
      { ref: "refs/agent-rishi/checkpoints/s1/11", reason: "empty" },
    ]);
    expect(report.damagedOwnRefs[0]?.movedTo).toBeTruthy();
    expect(existsSync(badOwnRef)).toBe(false);
    expect(existsSync(userLock)).toBe(true);
    expect(readFileSync(userLock, "utf8")).toBe("");
    expect(existsSync(ownLock)).toBe(true);
    expect(readFileSync(ownLock, "utf8")).toBe("partial");
  });
});

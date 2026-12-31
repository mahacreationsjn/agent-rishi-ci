import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FOLDER_BEHIND_INBOX_MS, type GithubPr, primaryFolderId } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/client";
import { sessions } from "../src/db/schema";
import { EventStore } from "../src/events/store";
import { type Exec, runTool } from "../src/services/exec";
import { InboxService } from "../src/services/inbox-service";
import { checkPathCollisions } from "../src/services/projects/folder-sync-diff";
import type { FolderTarget } from "../src/services/projects/folder-sync-exec";
import {
  buildFolderGitCommand,
  FOLDER_GIT_ENV_ARGS,
  FOLDER_GIT_SAFE_ARGS,
  validateWslFolderPath,
} from "../src/services/projects/folder-sync-exec";
import {
  FolderSyncService,
  folderBehindInboxId,
} from "../src/services/projects/folder-sync-service";
import { ProjectService } from "../src/services/projects/project-service";

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
};

function gitSync(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" }).trim();
}

async function waitUntil(check: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Snapshot every file, symlink, dir, content hash and permission inside `root` (including `.git`). */
function snapshotDir(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string) => {
    const entries = readdirSync(dir).sort();
    for (const name of entries) {
      const full = join(dir, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        out[r] = `symlink:${readlinkSync(full)}`;
      } else if (st.isDirectory()) {
        out[r] = "dir";
        walk(full, r);
      } else {
        const hash = createHash("sha256").update(readFileSync(full)).digest("hex");
        out[r] = `file:${st.size}:${hash}`;
      }
    }
  };
  walk(root, "");
  return out;
}

interface TestRepo {
  root: string;
  origin: string;
  work: string;
  other: string;
  commitOnOrigin: (
    files: Record<string, string>,
    message: string,
    mode?: Record<string, string>,
    gitExtra?: string[],
  ) => string;
}

function makeTempRepos(baseDir: string): TestRepo {
  const root = mkdtempSync(join(baseDir, "fsync-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const other = join(root, "pusher");
  mkdirSync(origin);
  gitSync(origin, ["init", "--bare", "--initial-branch=main"]);
  gitSync(root, ["clone", origin, other]);
  writeFileSync(join(other, "README.md"), "hello\n", "utf8");
  gitSync(other, ["add", "."]);
  gitSync(other, ["commit", "-m", "init"]);
  gitSync(other, ["push", "-u", "origin", "main"]);
  gitSync(root, ["clone", origin, work]);

  const commitOnOrigin = (
    files: Record<string, string>,
    message: string,
    modes?: Record<string, string>,
    gitExtra: string[] = [],
  ) => {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(other, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content, "utf8");
    }
    gitSync(other, [...gitExtra, "add", "."]);
    if (modes) {
      for (const [rel, mode] of Object.entries(modes)) {
        gitSync(other, ["update-index", `--chmod=${mode}`, rel]);
      }
    }
    gitSync(other, [...gitExtra, "commit", "-m", message]);
    gitSync(other, [
      ...gitExtra,
      "push",
      ...(gitExtra.length > 0 ? ["--no-verify"] : []),
      "origin",
      "main",
    ]);
    return gitSync(other, ["rev-parse", "HEAD"]);
  };

  return { root, origin, work, other, commitOnOrigin };
}

function createHarness(
  baseDir: string,
  opts: {
    now?: () => number;
    beforeMergeCheck?: () => Promise<void> | void;
  } = {},
) {
  const dbPath = join(baseDir, "test.sqlite");
  const opened = openDatabase(dbPath);
  const store = new EventStore(opened.db);
  const inbox = new InboxService(opened.db, store, () => async () => {});
  const projects = new ProjectService({
    db: opened.db,
    store,
    exec: runTool,
    projectsDir: join(baseDir, "projects"),
  });
  const sync = new FolderSyncService({
    db: opened.db,
    store,
    projects,
    inbox,
    exec: runTool,
    now: opts.now,
    beforeMergeCheck: opts.beforeMergeCheck,
    regularSyncIntervalMs: 60_000,
  });
  return { opened, store, inbox, projects, sync, dbPath };
}

async function waitTicks(ms = 30): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

describe("FolderSyncService real-git safety (#167)", () => {
  let baseDir: string;
  const openDbs: Array<{ close: () => void }> = [];

  beforeEach(() => {
    baseDir = mkdtempSync(join(tmpdir(), "ar-fsync-test-"));
  });

  afterEach(() => {
    while (openDbs.length > 0) {
      try {
        openDbs.pop()?.close();
      } catch {
        // already closed
      }
    }
    rmSync(baseDir, { recursive: true, force: true });
  });

  const makeHarness = (
    dir: string,
    opts: { now?: () => number; beforeMergeCheck?: () => Promise<void> | void } = {},
  ) => {
    const h = createHarness(dir, opts);
    openDbs.push(h.opened);
    return h;
  };

  it("fast-forwards a clean checkout behind origin and updates existing origin/main ref", async () => {
    const r = makeTempRepos(baseDir);
    const h = makeHarness(baseDir);
    const { project } = await h.projects.create({ source: { type: "local", path: r.work } });
    const nextSha = r.commitOnOrigin({ "a.txt": "new\n" }, "add a");

    const res = await h.sync.syncNow(project.id);
    const primary = res.folders[0];
    expect(primary?.outcome).toBe("updated");
    expect(primary?.headSha).toBe(nextSha);
    expect(primary?.lastUpdatedAt).not.toBeNull();
    expect(readFileSync(join(r.work, "a.txt"), "utf8").replaceAll("\r\n", "\n")).toBe("new\n");
    expect(gitSync(r.work, ["rev-parse", "refs/remotes/origin/main"])).toBe(nextSha);
    h.opened.close();
  });

  it("reports already_current and leaves folder byte-for-byte unchanged", async () => {
    const r = makeTempRepos(baseDir);
    const h = makeHarness(baseDir);
    const { project } = await h.projects.create({ source: { type: "local", path: r.work } });
    const before = snapshotDir(r.work);

    const res = await h.sync.syncNow(project.id);
    expect(res.folders[0]?.outcome).toBe("already_current");
    expect(snapshotDir(r.work)).toEqual(before);
    h.opened.close();
  });

  it("refuses dirty staged/unstaged files with count and preserves folder byte-for-byte", async () => {
    const r = makeTempRepos(baseDir);
    const h = makeHarness(baseDir);
    const { project } = await h.projects.create({ source: { type: "local", path: r.work } });
    r.commitOnOrigin({ "a.txt": "new\n" }, "add a");
    writeFileSync(join(r.work, "README.md"), "dirty\n", "utf8");
    writeFileSync(join(r.work, "staged.txt"), "staged\n", "utf8");
    gitSync(r.work, ["add", "staged.txt"]);
    const before = snapshotDir(r.work);

    const res = await h.sync.syncNow(project.id);
    expect(res.folders[0]?.reason).toBe("uncommitted_changes");
    expect(res.folders[0]?.message).toBe("2 changed files");
    expect(snapshotDir(r.work)).toEqual(before);
    h.opened.close();
  });

  it("refuses an untracked file in the way and preserves folder byte-for-byte", async () => {
    const r = makeTempRepos(baseDir);
    const h = makeHarness(baseDir);
    const { project } = await h.projects.create({ source: { type: "local", path: r.work } });
    r.commitOnOrigin({ "new.txt": "remote\n" }, "add new.txt");
    writeFileSync(join(r.work, "new.txt"), "local-untracked\n", "utf8");
    const before = snapshotDir(r.work);

    const res = await h.sync.syncNow(project.id);
    expect(res.folders[0]?.reason).toBe("untracked_conflict");
    expect(readFileSync(join(r.work, "new.txt"), "utf8")).toBe("local-untracked\n");
    expect(snapshotDir(r.work)).toEqual(before);
    h.opened.close();
  });

  it("refuses an ignored .env file in the way and preserves folder byte-for-byte", async () => {
    const r = makeTempRepos(baseDir);
    r.commitOnOrigin({ ".gitignore": ".env\n" }, "ignore .env");
    gitSync(r.work, ["pull", "--ff-only"]);
    const h = makeHarness(baseDir);
    const { project } = await h.projects.create({ source: { type: "local", path: r.work } });
    writeFileSync(join(r.work, ".env"), "SECRET=keep-me\n", "utf8");
    // Remote force-adds .env even though it is ignored.
    writeFileSync(join(r.other, ".env"), "SECRET=remote\n", "utf8");
    gitSync(r.other, ["add", "-f", ".env"]);
    gitSync(r.other, ["commit", "-m", "add .env"]);
    gitSync(r.other, ["push", "origin", "main"]);
    const before = snapshotDir(r.work);

    const res = await h.sync.syncNow(project.id);
    expect(res.folders[0]?.reason).toBe("untracked_conflict");
    expect(readFileSync(join(r.work, ".env"), "utf8")).toBe("SECRET=keep-me\n");
    expect(snapshotDir(r.work)).toEqual(before);
    h.opened.close();
  });

  it("asks git for whole ignored folders and still sees a file inside one", async () => {
    const folder = { kind: "local" as const, path: baseDir, wslDistro: null, wslUser: null };
    const wslFolder = { kind: "wsl" as const, path: "/repo", wslDistro: "Ubuntu", wslUser: null };
    const asked: string[][] = [];
    const exec: Exec = async (_command, args) => {
      asked.push([...args]);
      const stdout = args.includes("--ignored") ? "deps/\0.env\0out/build/\0" : "a.ts\0";
      return { code: 0, stdout, stderr: "", notFound: false, timedOut: false, path: null };
    };
    mkdirSync(join(baseDir, "deps"), { recursive: true });
    writeFileSync(join(baseDir, "deps", "kept.txt"), "mine", "utf8");
    const check = (path: string, where = folder as FolderTarget) =>
      checkPathCollisions(exec, where, "HEAD", ["notes/todo.md"], [path], { platform: "win32" });

    expect(await check("deps/new.txt")).toBeNull();
    expect(await check("deps/kept.txt")).toBe("deps/kept.txt");
    expect(asked.some((a) => a.includes("--ignored") && a.includes("--directory"))).toBe(true);
    for (const path of ["deps", "out", ".env", ".ENV", ".env/x", "notes", "notes/todo.md/x"]) {
      expect(await check(path), path).toBe(path);
    }
    expect(await check("notes/other.md")).toBeNull();
    // Inside WSL nothing looks into the folder, so a new file there is left alone.
    expect(await check("deps/new.txt", wslFolder)).toBe("deps/new.txt");
    expect(await check(".ENV", wslFolder)).toBeNull();
  });

  it("refuses when merge.autoStash=true is set with dirty changes and creates no stash", async () => {
    const r = makeTempRepos(baseDir);
    gitSync(r.work, ["config", "merge.autoStash", "true"]);
    const h = makeHarness(baseDir);
    const { project } = await h.projects.create({ source: { type: "local", path: r.work } });
    r.commitOnOrigin({ "a.txt": "new\n" }, "add a");
    writeFileSync(join(r.work, "README.md"), "local-edit\n", "utf8");
    const before = snapshotDir(r.work);

    const res = await h.sync.syncNow(project.id);
    expect(res.folders[0]?.reason).toBe("uncommitted_changes");
    expect(gitSync(r.work, ["stash", "list"])).toBe("");
    expect(snapshotDir(r.work)).toEqual(before);
    h.opened.close();
  });

  it("refuses local commits, another branch, detached HEAD, rebase and index.lock byte-for-byte", async () => {
    const r = makeTempRepos(baseDir);
    const h = makeHarness(baseDir);
    const { project } = await h.projects.create({ source: { type: "local", path: r.work } });
    r.commitOnOrigin({ "a.txt": "remote\n" }, "add a");

    // Local commits
    writeFileSync(join(r.work, "local.txt"), "local\n", "utf8");
    gitSync(r.work, ["add", "local.txt"]);
    gitSync(r.work, ["commit", "-m", "local commit"]);
    let before = snapshotDir(r.work);
    expect((await h.sync.syncNow(project.id)).folders[0]?.reason).toBe("local_commits");
    expect(snapshotDir(r.work)).toEqual(before);

    // Reset test repo back for next checks
    const initSha = gitSync(r.work, ["rev-parse", "HEAD~1"]);
    gitSync(r.work, ["reset", "--hard", initSha]);

    // Another branch
    gitSync(r.work, ["checkout", "-b", "feature"]);
    before = snapshotDir(r.work);
    expect((await h.sync.syncNow(project.id)).folders[0]?.reason).toBe("not_on_default_branch");
    expect(snapshotDir(r.work)).toEqual(before);

    // Detached HEAD
    gitSync(r.work, ["checkout", "--detach", initSha]);
    before = snapshotDir(r.work);
    expect((await h.sync.syncNow(project.id)).folders[0]?.reason).toBe("detached_head");
    expect(snapshotDir(r.work)).toEqual(before);

    // Rebase in progress
    gitSync(r.work, ["checkout", "main"]);
    mkdirSync(join(r.work, ".git", "rebase-merge"));
    before = snapshotDir(r.work);
    expect((await h.sync.syncNow(project.id)).folders[0]?.reason).toBe("operation_in_progress");
    expect(snapshotDir(r.work)).toEqual(before);
    rmSync(join(r.work, ".git", "rebase-merge"), { recursive: true });

    // index.lock
    writeFileSync(join(r.work, ".git", "index.lock"), "", "utf8");
    before = snapshotDir(r.work);
    expect((await h.sync.syncNow(project.id)).folders[0]?.reason).toBe("index_lock");
    expect(snapshotDir(r.work)).toEqual(before);
    h.opened.close();
  });

  it("never runs repository hooks during a clean fast-forward", async () => {
    const r = makeTempRepos(baseDir);
    const marker = join(r.root, "hook-ran.txt");
    const hooksDir = join(r.work, ".git", "hooks");
    mkdirSync(hooksDir, { recursive: true });
    for (const hook of ["post-merge", "pre-merge-commit"]) {
      const hookPath = join(hooksDir, hook);
      writeFileSync(hookPath, `#!/bin/sh\necho ran > "${marker.replaceAll("\\", "/")}"\n`, "utf8");
      chmodSync(hookPath, 0o755);
    }
    const h = makeHarness(baseDir);
    const { project } = await h.projects.create({ source: { type: "local", path: r.work } });
    const nextSha = r.commitOnOrigin({ "clean.txt": "ok\n" }, "clean");

    const res = await h.sync.syncNow(project.id);
    expect(res.folders[0]?.outcome).toBe("updated");
    expect(res.folders[0]?.headSha).toBe(nextSha);
    expect(existsSync(marker)).toBe(false);
    h.opened.close();
  });

  it("rejects a folder belonging to another repository on add and before sync", async () => {
    const r = makeTempRepos(baseDir);
    const otherRepo = makeTempRepos(baseDir);
    const h = makeHarness(baseDir);
    const { project } = await h.projects.create({ source: { type: "local", path: r.work } });

    await expect(
      h.sync.addFolder(project.id, { kind: "local", path: otherRepo.work }),
    ).rejects.toMatchObject({ code: "wrong_repository" });

    // Add a valid clone, then repoint its origin to another repo.
    const second = join(r.root, "second");
    gitSync(r.root, ["clone", r.origin, second]);
    const added = await h.sync.addFolder(project.id, { kind: "local", path: second });
    gitSync(second, ["remote", "set-url", "origin", otherRepo.origin]);
    const before = snapshotDir(second);
    const res = await h.sync.syncNow(project.id, { folderId: added.id });
    expect(res.folders.find((f) => f.folderId === added.id)?.reason).toBe("wrong_repository");
    expect(snapshotDir(second)).toEqual(before);
    h.opened.close();
  });

  it("handles offline remote gracefully and preserves folder byte-for-byte", async () => {
    const r = makeTempRepos(baseDir);
    const h = makeHarness(baseDir);
    const { project } = await h.projects.create({ source: { type: "local", path: r.work } });
    gitSync(r.work, ["remote", "set-url", "origin", join(r.root, "missing-remote.git")]);
    const before = snapshotDir(r.work);

    const res = await h.sync.syncNow(project.id);
    expect(res.folders[0]?.outcome).toBe("failed");
    expect(snapshotDir(r.work)).toEqual(before);
    h.opened.close();
  });

  it("coalesces concurrent syncs for the same folder", async () => {
    const r = makeTempRepos(baseDir);
    const h = makeHarness(baseDir);
    const { project } = await h.projects.create({ source: { type: "local", path: r.work } });
    const nextSha = r.commitOnOrigin({ "a.txt": "1\n" }, "add a");

    const [a, b] = await Promise.all([h.sync.syncNow(project.id), h.sync.syncNow(project.id)]);
    expect(a.folders[0]?.headSha).toBe(nextSha);
    expect(b.folders[0]?.headSha).toBe(nextSha);
    h.opened.close();
  });

  it("does not auto-sync when setting is off, and syncs on pr.merged without sessionId when on", async () => {
    const r = makeTempRepos(baseDir);
    const h = makeHarness(baseDir);
    const { project } = await h.projects.create({ source: { type: "local", path: r.work } });
    h.sync.start();
    const sha1 = r.commitOnOrigin({ "one.txt": "1\n" }, "commit 1");
    const prEvent = (num: number): GithubPr => ({
      id: `${project.id}:${num}`,
      projectId: project.id,
      number: num,
      title: "PR",
      state: "merged",
      url: "https://github.com/acme/repo/pull/1",
      headBranch: "feat",
      baseBranch: "main",
      checks: { state: "success", total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
      sessionId: null,
      author: "alice",
      headSha: sha1,
      reviewDecision: "none",
      reviews: [],
      mergeable: "unknown",
      linkedIssues: [],
      commits: [],
      createdAt: "2026-12-31T00:00:00.000Z",
      updatedAt: "2026-12-31T00:00:00.000Z",
      mergedAt: "2026-12-31T00:00:00.000Z",
      closedAt: null,
    });

    // Setting off: pr.merged and onRegularSync do nothing.
    h.store.append([{ type: "pr.merged", sessionId: null, payload: { pr: prEvent(1) } }]);
    h.sync.onRegularSync(project.id);
    await waitTicks(60);
    expect(gitSync(r.work, ["rev-parse", "HEAD"])).not.toBe(sha1);

    // Enable setting: pr.merged with sessionId: null triggers sync.
    h.projects.update(project.id, { keepDefaultBranchUpdated: true });
    h.store.append([{ type: "pr.merged", sessionId: null, payload: { pr: prEvent(2) } }]);
    await waitUntil(() => gitSync(r.work, ["rev-parse", "HEAD"]) === sha1, 20_000);
    expect(gitSync(r.work, ["rev-parse", "HEAD"])).toBe(sha1);
    await h.sync.stop();
    h.opened.close();
  });

  it("merges exact verified targetSha even if origin advances after staging inspection", async () => {
    const r = makeTempRepos(baseDir);
    let checkedSha = "";
    const h = makeHarness(baseDir, {
      beforeMergeCheck: () => {
        // Advance origin after staging inspection already picked checkedSha.
        r.commitOnOrigin({ "later.txt": "must-not-merge\n" }, "later commit");
      },
    });
    const { project } = await h.projects.create({ source: { type: "local", path: r.work } });
    checkedSha = r.commitOnOrigin({ "verified.txt": "merge-me\n" }, "verified commit");

    const res = await h.sync.syncNow(project.id);
    expect(res.folders[0]?.outcome).toBe("updated");
    expect(res.folders[0]?.headSha).toBe(checkedSha);
    expect(existsSync(join(r.work, "verified.txt"))).toBe(true);
    expect(existsSync(join(r.work, "later.txt"))).toBe(false);
    h.opened.close();
  });

  it("pre-merge re-check aborts byte-for-byte if a file becomes dirty during sync", async () => {
    const r = makeTempRepos(baseDir);
    const h = makeHarness(baseDir, {
      beforeMergeCheck: () => {
        writeFileSync(join(r.work, "README.md"), "late-edit\n", "utf8");
      },
    });
    const { project } = await h.projects.create({ source: { type: "local", path: r.work } });
    r.commitOnOrigin({ "a.txt": "new\n" }, "add a");
    const initHead = gitSync(r.work, ["rev-parse", "HEAD"]);

    const res = await h.sync.syncNow(project.id);
    expect(res.folders[0]?.reason).toBe("uncommitted_changes");
    expect(gitSync(r.work, ["rev-parse", "HEAD"])).toBe(initHead);
    expect(existsSync(join(r.work, "a.txt"))).toBe(false);
    h.opened.close();
  });

  it("skips with in_use when an active session works in the folder, not in a separate worktree", async () => {
    const r = makeTempRepos(baseDir);
    const h = makeHarness(baseDir);
    const { project } = await h.projects.create({ source: { type: "local", path: r.work } });
    const nextSha = r.commitOnOrigin({ "a.txt": "new\n" }, "add a");

    // Insert an active session working in a SEPARATE worktree: must NOT block.
    const wtDir = join(r.root, "separate-wt");
    mkdirSync(wtDir);
    h.opened.db
      .insert(sessions)
      .values({
        id: "sess_wt",
        projectId: project.id,
        role: "agent",
        startedBy: { kind: "user" },
        purpose: "worktree work",
        workKey: "k1",
        scope: { projectId: project.id },
        provider: "fake",
        autonomy: "auto",
        status: "running",
        cwd: wtDir,
        worktreePath: wtDir,
        createdAt: "2026-12-31T00:00:00.000Z",
        updatedAt: "2026-12-31T00:00:00.000Z",
      })
      .run();

    // Now add an active session working IN the project folder itself: MUST block.
    h.opened.db
      .insert(sessions)
      .values({
        id: "sess_root",
        projectId: project.id,
        role: "agent",
        startedBy: { kind: "user" },
        purpose: "root work",
        workKey: "k2",
        scope: { projectId: project.id },
        provider: "fake",
        autonomy: "auto",
        status: "running",
        cwd: r.work,
        worktreePath: null,
        createdAt: "2026-12-31T00:00:00.000Z",
        updatedAt: "2026-12-31T00:00:00.000Z",
      })
      .run();
    const before = snapshotDir(r.work);
    let res = await h.sync.syncNow(project.id);
    expect(res.folders[0]?.reason).toBe("in_use");
    expect(snapshotDir(r.work)).toEqual(before);

    // Stop the root session; the worktree session remains active and must NOT block.
    h.opened.db.delete(sessions).run();
    h.opened.db
      .insert(sessions)
      .values({
        id: "sess_wt_2",
        projectId: project.id,
        role: "agent",
        startedBy: { kind: "user" },
        purpose: "worktree work",
        workKey: "k1",
        scope: { projectId: project.id },
        provider: "fake",
        autonomy: "auto",
        status: "running",
        cwd: wtDir,
        worktreePath: wtDir,
        createdAt: "2026-12-31T00:00:00.000Z",
        updatedAt: "2026-12-31T00:00:00.000Z",
      })
      .run();
    res = await h.sync.syncNow(project.id);
    expect(res.folders[0]?.outcome).toBe("updated");
    expect(res.folders[0]?.headSha).toBe(nextSha);
    h.opened.close();
  });

  it("refuses submodule and Git LFS updates byte-for-byte", async () => {
    const r = makeTempRepos(baseDir);
    const h = makeHarness(baseDir);
    const { project } = await h.projects.create({ source: { type: "local", path: r.work } });

    r.commitOnOrigin(
      { ".gitmodules": '[submodule "x"]\n\tpath = x\n\turl = https://example.com/x.git\n' },
      "add submodule",
    );
    let before = snapshotDir(r.work);
    expect((await h.sync.syncNow(project.id)).folders[0]?.reason).toBe("submodule_update");
    expect(snapshotDir(r.work)).toEqual(before);

    // Fresh repo for LFS test.
    const lfsRepo = makeTempRepos(baseDir);
    const h2 = makeHarness(
      join(baseDir, "lfs-db-dir").replace(/.*/, (d) => {
        mkdirSync(d, { recursive: true });
        return d;
      }),
    );
    const { project: p2 } = await h2.projects.create({
      source: { type: "local", path: lfsRepo.work },
    });
    lfsRepo.commitOnOrigin(
      {
        ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\n",
        "asset.bin":
          "version https://git-lfs.github.com/spec/v1\noid sha256:0000000000000000000000000000000000000000000000000000000000000000\nsize 12\n",
      },
      "add lfs file",
      undefined,
      [
        "-c",
        "filter.lfs.clean=cat",
        "-c",
        "filter.lfs.smudge=cat",
        "-c",
        "filter.lfs.required=false",
      ],
    );
    before = snapshotDir(lfsRepo.work);
    expect((await h2.sync.syncNow(p2.id)).folders[0]?.reason).toBe("lfs_update");
    expect(snapshotDir(lfsRepo.work)).toEqual(before);
    h.opened.close();
    h2.opened.close();
  });

  it("raises one inbox item after a folder stays behind for 7 days and settles it once caught up", async () => {
    const r = makeTempRepos(baseDir);
    let clock = Date.parse("2026-12-01T12:00:00.000Z");
    const h = makeHarness(baseDir, { now: () => clock });
    const { project } = await h.projects.create({ source: { type: "local", path: r.work } });
    r.commitOnOrigin({ "a.txt": "new\n" }, "add a");
    writeFileSync(join(r.work, "a.txt"), "blocking-untracked\n", "utf8");

    const id = folderBehindInboxId(primaryFolderId(project.id));
    await h.sync.syncNow(project.id);
    expect(h.inbox.find(id)).toBeUndefined();

    clock += FOLDER_BEHIND_INBOX_MS - 60_000;
    await h.sync.syncNow(project.id);
    expect(h.inbox.find(id)).toBeUndefined();

    clock += 120_000;
    await h.sync.syncNow(project.id);
    expect(h.inbox.find(id)?.status).toBe("open");

    // Remove the blocking untracked file and sync again: inbox item settles automatically.
    rmSync(join(r.work, "a.txt"));
    const res = await h.sync.syncNow(project.id);
    expect(res.folders[0]?.outcome).toBe("updated");
    expect(h.inbox.find(id)?.status).toBe("resolved");
    h.opened.close();
  });

  it("builds safe WSL git argv without safe.directory or core.fileMode overrides", () => {
    expect(validateWslFolderPath("C:\\repo")).not.toBeNull();
    expect(validateWslFolderPath("/home/user/../etc")).not.toBeNull();
    expect(validateWslFolderPath("/home/user/my repo")).toBeNull();

    const built = buildFolderGitCommand(
      { kind: "wsl", path: "/home/user/my repo", wslDistro: "Ubuntu", wslUser: "dev" },
      ["status"],
      { platform: "win32", readOnly: true },
    );
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.value.command).toBe("wsl.exe");
      expect(built.value.args.slice(0, 5)).toEqual(["-d", "Ubuntu", "--user", "dev", "--exec"]);
      expect(built.value.args.slice(5, 6 + FOLDER_GIT_ENV_ARGS.length)).toEqual([
        "env",
        ...FOLDER_GIT_ENV_ARGS,
      ]);
      const gitIdx = 6 + FOLDER_GIT_ENV_ARGS.length;
      expect(built.value.args.slice(gitIdx, gitIdx + 3)).toEqual([
        "git",
        "-C",
        "/home/user/my repo",
      ]);
      for (const arg of FOLDER_GIT_SAFE_ARGS) {
        expect(built.value.args).toContain(arg);
      }
      expect(built.value.args).toContain("--no-optional-locks");
      expect(built.value.args.join(" ")).not.toContain("safe.directory");
      expect(built.value.args.join(" ")).not.toContain("core.fileMode");
    }

    const linux = buildFolderGitCommand(
      { kind: "wsl", path: "/home/user/repo", wslDistro: "Ubuntu", wslUser: null },
      ["status"],
      { platform: "linux" },
    );
    expect(linux.ok).toBe(false);
    if (!linux.ok) expect(linux.reason).toBe("wsl_unavailable");
  });
});

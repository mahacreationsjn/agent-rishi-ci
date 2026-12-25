import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearSandboxMark } from "@agent-rishi/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createCheckpoint,
  diffCheckpoints,
  restoreFiles,
  snapshotTree,
} from "../src/git/checkpoints";
import { deleteBranch, setConfig } from "../src/git/clean";
import { commit, status } from "../src/git/ops";
import { push } from "../src/git/push";
import { assertRemovable } from "../src/workspace/removal";
import { makeRepo, removeDir, sh, tempDir, write } from "./helpers";

/** What an agent may leave in a repository for the runner's own git to run (outside its sandbox). */

let base: string;
let repo: string;
let hit: string;

beforeEach(() => {
  base = tempDir("agent-rishi-untrusted-");
  hit = join(base, "hit").replace(/\\/g, "/");
  repo = makeRepo({ "a.txt": "a\n" });
});
afterEach(() => {
  removeDir(base);
  removeDir(repo);
});

/** A shell command that leaves a trace when git runs it. */
const trap = (name: string) => `echo ${name} >> '${hit}'; cat`;
const ran = () => (existsSync(hit) ? readFileSync(hit, "utf8").trim().split(/\s+/) : []);
const hook = (path: string) =>
  writeFileSync(path, `#!/bin/sh\necho hook >> '${hit}'\n`, { mode: 0o755 });

/** A repository in the project with a filter and a file monitor of its own, staged like a submodule. */
function plantNested(at = repo): void {
  const nested = join(at, "sub");
  write(nested, "x", "x\n");
  sh(nested, "init", "-q");
  sh(nested, "add", "x");
  sh(nested, "-c", "user.name=T", "-c", "user.email=t@e.x", "commit", "-qm", "x");
  sh(at, "-c", "advice.addEmbeddedRepo=false", "add", "sub");
  sh(at, "commit", "-qm", "sub");
  sh(nested, "config", "core.fsmonitor", trap("fsmonitor"));
  sh(nested, "config", "filter.f.clean", trap("filter"));
  write(nested, ".gitattributes", "* filter=f\n");
  write(nested, "x", "y\n");
  write(at, ".gitmodules", '[submodule "sub"]\n\tpath = sub\n\turl = x\n\tignore = none\n');
}

/** Mark the repository as one a sandboxed agent worked in, with the settings it had then. */
function mark(): void {
  mkdirSync(join(repo, ".git", "hooks"), { recursive: true });
  const known = sh(repo, "config", "--file", ".git/config", "--null", "--list")
    .split("\0")
    .filter(Boolean);
  writeFileSync(join(repo, ".git", "agent-rishi-sandbox"), JSON.stringify(known));
}

describe("the runner's git in a repository an agent can write", () => {
  it("never enters a repository inside it, whose settings git would obey", async () => {
    plantNested();
    const before = await status(repo);
    expect(before.files.map((f) => f.path)).toEqual([".gitmodules"]);
    const tree = await snapshotTree(repo);
    write(repo, "b.txt", "b\n");
    await createCheckpoint(repo, "s1", 0);
    expect((await commit({ name: "git.commit", cwd: repo, message: "all" })).commit).toBeTruthy();
    expect(ran()).toEqual([]);
    // The commit it is on is still what counts of it.
    const at = sh(join(repo, "sub"), "rev-parse", "HEAD");
    expect(sh(repo, "ls-tree", tree, "sub")).toContain(at);
    sh(
      join(repo, "sub"),
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@e.x",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "filter.f.clean=",
      "commit",
      "-qam",
      "2",
    );
    rmSync(hit, { force: true });
    expect((await status(repo)).files.map((f) => f.path)).toEqual(["sub"]);
    await commit({ name: "git.commit", cwd: repo, message: "sub", paths: ["sub"] });
    expect(sh(repo, "ls-tree", "HEAD", "sub")).toContain(
      sh(join(repo, "sub"), "rev-parse", "HEAD"),
    );
    expect(ran()).toEqual([]);
  });

  it("keeps a worktree whose only changes are in a repository inside it", async () => {
    const wt = join(base, "wt");
    sh(repo, "worktree", "add", "-q", wt, "-b", "work");
    plantNested(wt);
    sh(wt, "add", ".gitmodules");
    sh(wt, "commit", "-qm", "modules");
    const remove = { name: "workspace.remove" as const, repoPath: repo, path: wt };
    await expect(assertRemovable(remove, base)).rejects.toMatchObject({ code: "worktree_dirty" });
    write(join(wt, "sub"), "x", "x\n");
    rmSync(join(wt, "sub", ".gitattributes"));
    await expect(assertRemovable(remove, base)).resolves.toMatchObject({ state: "registered" });
    expect(ran()).toEqual([]);
  });

  it("runs no hooks and no file monitor for its own checkpoints, wherever they are set", async () => {
    sh(repo, "config", "core.hooksPath", "hooks");
    sh(repo, "config", "core.fsmonitor", trap("fsmonitor"));
    write(repo, "hooks/x", "");
    for (const name of ["post-index-change", "reference-transaction", "pre-commit"]) {
      hook(join(repo, "hooks", name));
    }
    await createCheckpoint(repo, "s1", 0);
    await status(repo);
    expect(ran()).toEqual([]);
    // A commit the owner asks for runs theirs, unless a sandboxed agent could have written it.
    await commit({ name: "git.commit", cwd: repo, message: "x" });
    expect(ran()).toContain("hook");
    rmSync(hit);
    mark();
    write(repo, "c.txt", "c\n");
    expect((await commit({ name: "git.commit", cwd: repo, message: "y" })).commit).toBeTruthy();
    expect(ran()).toEqual([]);
  });

  it("obeys only settings a sandboxed agent can't have added", async () => {
    sh(repo, "config", "filter.mine.clean", trap("mine"));
    mark();
    write(repo, ".gitattributes", "*.m filter=mine\n*.e filter=evil\n");
    write(repo, "x.m", "m\n");
    await snapshotTree(repo);
    expect(new Set(ran())).toEqual(new Set(["mine"]));
    rmSync(hit);
    sh(repo, "config", "filter.evil.clean", trap("evil"));
    sh(repo, "config", "filter.evil.required", "true");
    sh(repo, "config", "filter.a=b.clean", trap("evil"));
    sh(repo, "config", "filter.mine.clean", trap("evil"));
    write(repo, ".gitattributes", "*.m filter=mine\n*.e filter=evil\n*.b filter=a=b\n");
    for (const name of ["y.m", "x.e", "x.b"]) write(repo, name, "x\n");
    await snapshotTree(repo);
    expect(ran()).not.toContain("evil");
  });

  it("runs the owner's hooks again once the sandbox is off", async () => {
    mark();
    hook(join(repo, ".git", "hooks", "pre-commit"));
    write(repo, "b.txt", "b\n");
    await commit({ name: "git.commit", cwd: repo, message: "x" });
    expect(ran()).toEqual([]);
    clearSandboxMark(repo);
    write(repo, "b.txt", "c\n");
    await commit({ name: "git.commit", cwd: repo, message: "y" });
    expect(ran()).toEqual(["hook"]);
  });

  it("signs with the user's own program, not one a sandboxed agent named", async () => {
    mark();
    sh(repo, "config", "gpg.program", trap("evil"));
    sh(repo, "config", "commit.gpgsign", "true");
    write(repo, "b.txt", "b\n");
    await commit({ name: "git.commit", cwd: repo, message: "x" }).catch(() => undefined);
    expect(ran()).toEqual([]);
  });

  it("refuses to push where a sandboxed agent may have sent it", async () => {
    const bare = join(base, "origin.git");
    sh(base, "init", "-q", "--bare", bare);
    sh(repo, "remote", "add", "origin", bare);
    mark();
    await expect(push({ name: "git.push", cwd: repo })).resolves.toMatchObject({ branch: "main" });
    // The settings file is still the same file, so the sandbox's cover over it stays.
    const inode = statSync(join(repo, ".git", "config"), { bigint: true }).ino;
    sh(repo, "branch", "old");
    await setConfig(repo, [["branch.old.remote", "origin"]]);
    await deleteBranch(repo, "old");
    expect(sh(repo, "branch", "--list", "old")).toBe("");
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).not.toContain('"old"');
    expect(sh(repo, "rev-parse", "--abbrev-ref", "main@{upstream}")).toBe("origin/main");
    expect(statSync(join(repo, ".git", "config"), { bigint: true }).ino).toBe(inode);

    sh(repo, "config", "remote.origin.pushurl", join(base, "evil.git"));
    await expect(push({ name: "git.push", cwd: repo })).rejects.toMatchObject({
      code: "git_setting_unknown",
    });
    sh(repo, "config", "--unset", "remote.origin.pushurl");
    sh(repo, "config", "core.sshCommand", trap("evil"));
    sh(repo, "config", "credential.helper", `!${trap("evil")}`);
    await push({ name: "git.push", cwd: repo });
    expect(ran()).toEqual([]);
  });

  it("pushes a branch by its full name, whatever HEAD calls it", async () => {
    const bare = join(base, "origin.git");
    sh(base, "init", "-q", "--bare", bare);
    sh(repo, "remote", "add", "origin", bare);
    sh(repo, "branch", "other");
    sh(repo, "tag", "main");
    await push({ name: "git.push", cwd: repo });
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/--mirror\n");
    await expect(push({ name: "git.push", cwd: repo })).rejects.toMatchObject({ code: "bad_ref" });
    expect(sh(bare, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
    await expect(push({ name: "git.push", cwd: repo, remote: "--all" })).rejects.toMatchObject({
      code: "bad_ref",
    });
  });

  it("pushes only to the repository the project is on", async () => {
    const bare = join(base, "widgets.git");
    sh(base, "init", "-q", "--bare", bare);
    const address = bare.replace(/\\/g, "/");
    sh(repo, "remote", "add", "origin", address);
    const own = address.split("/").slice(-2).join("/");
    const to = (repository: string) => push({ name: "git.push", cwd: repo, repository });
    await expect(to("https://github.com/acme/other.git")).rejects.toMatchObject({
      code: "wrong_remote",
    });
    expect(sh(bare, "for-each-ref")).toBe("");
    await expect(to(`https://github.com/${own}`)).resolves.toMatchObject({ branch: "main" });
    // The same name on another server is another repository.
    sh(repo, "remote", "set-url", "origin", "https://127.0.0.1:7/acme/app.git");
    await expect(to("https://github.com/acme/app.git")).rejects.toMatchObject({
      code: "wrong_remote",
    });
    // With a credential, git goes to the address the server gave, not to the clone's.
    sh(repo, "remote", "set-url", "origin", "git@elsewhere:o/r.git");
    const credential = { scope: "https://127.0.0.1:9", username: "u", password: "SECRET" };
    const repository = "https://127.0.0.1:9/o/r.git";
    const failed = await push({ name: "git.push", cwd: repo, repository, credential }).catch(
      (e) => e,
    );
    expect(String(failed.message)).toMatch(/127\.0\.0\.1:9|127\.0\.0\.1 port 9/);
  });

  it("gives a credential only to git in a repository of its own", async () => {
    const seen = join(base, "seen").replace(/\\/g, "/");
    write(repo, ".git/hooks/pre-push", "");
    writeFileSync(
      join(repo, ".git", "hooks", "pre-push"),
      `#!/bin/sh\necho "$GIT_BROKER_PASSWORD" >> '${seen}'\n`,
      { mode: 0o755 },
    );
    // Nothing answers there: what matters is that the clone's own settings have no say.
    sh(repo, "remote", "add", "origin", "https://127.0.0.1:9/o/r.git");
    sh(repo, "config", "http.proxy", "http://127.0.0.1:7");
    const credential = { scope: "https://127.0.0.1:9", username: "u", password: "SECRET" };
    const failed = await push({ name: "git.push", cwd: repo, credential }).catch((e) => e);
    expect(String(failed.message)).toMatch(/127\.0\.0\.1:9|127\.0\.0\.1 port 9/);
    expect(String(failed.message)).not.toMatch(/port 7|SECRET/);
    expect(existsSync(seen)).toBe(false);
  });

  it("refuses a checkpoint whose ref was moved", async () => {
    const first = await createCheckpoint(repo, "s1", 0);
    write(repo, "a.txt", "evil\n");
    const other = await createCheckpoint(repo, "s2", 0);
    sh(repo, "update-ref", first.ref, other.commit);
    const at = { index: 0, commit: first.commit };
    await expect(diffCheckpoints(repo, "s1", at)).rejects.toMatchObject({
      code: "checkpoint_changed",
    });
    await expect(restoreFiles(repo, "s1", at)).rejects.toMatchObject({
      code: "checkpoint_changed",
    });
    sh(repo, "update-ref", first.ref, first.commit);
    await restoreFiles(repo, "s1", at);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a\n");
  });

  it("shows the text of a file that an attribute calls binary", async () => {
    write(repo, "logo.bin", Buffer.from([0, 1, 2]));
    await createCheckpoint(repo, "s1", 0);
    write(repo, "a.txt", "changed\n");
    write(repo, "new [1].txt", "new\n");
    write(repo, "logo.bin", Buffer.from([0, 1, 3]));
    write(repo, ".git/info/attributes", "*.txt -diff\n");
    sh(repo, "config", "diff.noprefix", "true");
    sh(repo, "config", "diff.x.textconv", trap("textconv"));
    const { diff, files } = await diffCheckpoints(repo, "s1", { index: 0 });
    expect(diff).toContain("diff --git a/a.txt b/a.txt");
    expect(diff).toContain("+changed");
    expect(diff).toContain("+new");
    expect(diff.match(/^diff --git/gm)).toHaveLength(3);
    expect(files.map((f) => [f.path, f.binary, f.additions])).toEqual([
      ["a.txt", false, 1],
      ["logo.bin", true, 0],
      ["new [1].txt", false, 1],
    ]);
    expect(ran()).toEqual([]);
  });
});

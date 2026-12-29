import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gitTrustArgs, trustGitFolders } from "../src/util/git-trust";

const WSL = ["%(prefix)///wsl.localhost/*", "%(prefix)///wsl$/*"];

describe("folders git trusts on Windows", () => {
  it("are WSL's and Agent Rishi's own worktrees, never every folder", () => {
    const env: NodeJS.ProcessEnv = {};
    trustGitFolders(env, { home: "C:\\Users\\o'dev\\.agent-rishi", platform: "win32" });
    expect(Object.keys(env)).toEqual(["GIT_CONFIG_PARAMETERS"]);
    // Read back by git itself, which only reads `safe.directory` as text here.
    const read = execFileSync("git", ["config", "--get-all", "safe.directory"], {
      env: { ...process.env, ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8",
    });
    expect(read.trim().split("\n")).toEqual([...WSL, "C:/Users/o'dev/.agent-rishi/wt/*"]);
    expect(gitTrustArgs("win32")).toEqual(
      ["core.filemode=false", ...WSL.map((f) => `safe.directory=${f}`)].flatMap((s) => ["-c", s]),
    );
  });

  it("keep settings already in the environment, and aren't added twice", () => {
    const env: NodeJS.ProcessEnv = { GIT_CONFIG_PARAMETERS: "'user.name=Dev'" };
    trustGitFolders(env, { platform: "win32" });
    const once = env.GIT_CONFIG_PARAMETERS;
    trustGitFolders(env, { platform: "win32" });
    expect(env.GIT_CONFIG_PARAMETERS).toBe(once);
    expect(once).toBe(
      ["user.name=Dev", "core.filemode=false", ...WSL.map((f) => `safe.directory=${f}`)]
        .map((p) => `'${p}'`)
        .join(" "),
    );
  });

  it("come with file permissions left out, which Windows can't read in a Linux repository", () => {
    const repo = mkdtempSync(join(tmpdir(), "agent-rishi-filemode-"));
    try {
      const git = (args: string[], env: NodeJS.ProcessEnv = {}) =>
        execFileSync("git", ["-C", repo, ...args], {
          env: { ...process.env, GIT_CONFIG_PARAMETERS: undefined, ...env },
          encoding: "utf8",
        });
      git(["init", "-q"]);
      writeFileSync(join(repo, "run.sh"), "echo\n");
      git(["add", "run.sh"]);
      // As Linux keeps it: a file that may be run, in a repository that compares permissions.
      git(["update-index", "--chmod=+x", "run.sh"]);
      git(["config", "core.filemode", "true"]);
      chmodSync(join(repo, "run.sh"), 0o644);
      expect(git(["diff", "--summary"])).toContain("mode change 100755 => 100644");
      const env: NodeJS.ProcessEnv = {};
      trustGitFolders(env, { platform: "win32" });
      expect(git(["diff", "--summary"], env)).toBe("");
      git(["add", "-A"], env);
      expect(git(["ls-files", "-s"], env)).toMatch(/^100755 /);
      expect(git(["config", "core.filemode"])).toBe("true\n");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("are none on other systems, where git can check the owner", () => {
    const env: NodeJS.ProcessEnv = {};
    trustGitFolders(env, { home: "/home/dev/.agent-rishi", platform: "linux" });
    expect(env).toEqual({});
    expect(gitTrustArgs("darwin")).toEqual([]);
  });
});

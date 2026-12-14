import { execFileSync } from "node:child_process";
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
    expect(gitTrustArgs("win32")).toEqual(WSL.flatMap((f) => ["-c", `safe.directory=${f}`]));
  });

  it("keep settings already in the environment, and aren't added twice", () => {
    const env: NodeJS.ProcessEnv = { GIT_CONFIG_PARAMETERS: "'user.name=Dev'" };
    trustGitFolders(env, { platform: "win32" });
    const once = env.GIT_CONFIG_PARAMETERS;
    trustGitFolders(env, { platform: "win32" });
    expect(env.GIT_CONFIG_PARAMETERS).toBe(once);
    expect(once).toBe(
      ["user.name=Dev", ...WSL.map((f) => `safe.directory=${f}`)].map((p) => `'${p}'`).join(" "),
    );
  });

  it("are none on other systems, where git can check the owner", () => {
    const env: NodeJS.ProcessEnv = {};
    trustGitFolders(env, { home: "/home/dev/.agent-rishi", platform: "linux" });
    expect(env).toEqual({});
    expect(gitTrustArgs("darwin")).toEqual([]);
  });
});

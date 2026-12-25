import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AutonomyLevel } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertClaudeEndpointPinned } from "../src/claude/connection-pin";
import { policyHook, ShellDirs } from "../src/claude/hook";
import { ClaudePolicy } from "../src/claude/permissions";
import { assertGeminiAuthPinned } from "../src/connection-launch";
import { parseJsonc } from "../src/util/jsonc";

const cwd = "/work/repo";
const ctx = { cwd, home: "/home/me", platform: "linux" as const, tempRoots: ["/tmp"] };
const LEVELS: AutonomyLevel[] = ["read_only", "supervised", "auto", "full"];
const policy = (level: AutonomyLevel, planning = false) => {
  const p = new ClaudePolicy(level, ctx, false, ["agent-rishi"]);
  p.setPlanning(planning);
  return p;
};
/** What each level does with a call: refuse it, ask, or let it run. */
const verdicts = (tool: string, input: Record<string, unknown>, planning = false) =>
  LEVELS.map((level) => {
    const p = policy(level, planning);
    return p.denial(tool, input) ? "deny" : p.gate(tool, input).ask ? "ask" : "run";
  });

describe("Claude's tools", () => {
  it("judges Monitor's command like Bash's", () => {
    expect(verdicts("Monitor", { command: "rm -rf ~/x" })).toEqual(["deny", "ask", "ask", "ask"]);
    expect(verdicts("Monitor", { command: "git status" })).toEqual(["run", "ask", "run", "run"]);
    expect(verdicts("Monitor", { command: "touch x" }, true)).toEqual(LEVELS.map(() => "deny"));
  });

  it("refuses or asks about a tool it doesn't know", () => {
    expect(verdicts("RunAnything", { x: 1 })).toEqual(["deny", "ask", "ask", "ask"]);
    expect(verdicts("RunAnything", { x: 1 }, true)).toEqual(LEVELS.map(() => "deny"));
    for (const tool of ["Read", "TodoWrite", "Task", "ToolSearch", "WebSearch"]) {
      expect(verdicts(tool, {}), tool).toEqual(LEVELS.map(() => "run"));
    }
  });

  it("refuses other servers' tools in a read-only session, and asks while planning", () => {
    expect(verdicts("mcp__files__write", {})).toEqual(["deny", "run", "run", "run"]);
    expect(verdicts("mcp__files__write", {}, true)).toEqual(["deny", "ask", "ask", "ask"]);
    expect(verdicts("mcp__agent-rishi__finish", {})).toEqual(LEVELS.map(() => "run"));
    expect(verdicts("mcp__agent-rishi-2__finish", {})[0]).toBe("deny");
  });

  it("remembers an edit by the file it writes, not by the words that name it", () => {
    const p = policy("supervised");
    p.allowForSession("Edit", { file_path: "index.ts" }, "/work/repo/a");
    expect(p.gate("Edit", { file_path: "/work/repo/a/index.ts" }).ask).toBe(false);
    expect(p.gate("Edit", { file_path: "index.ts" }, "/work/repo/b").ask).toBe(true);
    const notebook = { file_path: "/work/repo/a/index.ts", notebook_path: "/work/repo/x.ipynb" };
    expect(p.gate("NotebookEdit", notebook).ask).toBe(true);
  });
});

describe("Claude's hook", () => {
  const call = (id: string, dir: string, command: string) =>
    ({ tool_name: "Bash", tool_input: { command }, tool_use_id: id, cwd: dir }) as never;
  const opts = { signal: new AbortController().signal };

  it("keeps each call's own folder", async () => {
    const dirs = new ShellDirs();
    const hook = policyHook(policy("auto"), dirs);
    expect(dirs.isMissing("a")).toBe(false);
    await hook(call("a", "/work/repo", "ls"), "a", opts);
    await hook(call("b", "/work/repo/deep/er", "ls"), "b", opts);
    expect([dirs.of("a"), dirs.of("b")]).toEqual(["/work/repo", "/work/repo/deep/er"]);
    expect(dirs.isMissing("c")).toBe(true);
  });

  it("denies a call it fails to judge", async () => {
    const broken = {
      denial: () => {
        throw new RangeError("too deep");
      },
    } as never;
    expect(await policyHook(broken, new ShellDirs())(call("a", cwd, "x"), "a", opts)).toMatchObject(
      {
        hookSpecificOutput: { permissionDecision: "deny" },
      },
    );
  });
});

describe("a connection's key and the project's settings", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-rishi-pin-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const put = (name: string, text: string) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  };
  const env = (name: string) => JSON.stringify({ env: { [name]: "x" } });

  it("refuses variables that move the key, and takes others", () => {
    for (const name of [
      "ANTHROPIC_BASE_URL",
      "HTTPS_PROXY",
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "NODE_EXTRA_CA_CERTS",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB",
      "PATH",
    ]) {
      put(".claude/settings.json", env(name));
      expect(() => assertClaudeEndpointPinned(dir), name).toThrow(name);
    }
    for (const name of ["DATABASE_URL", "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "TZ"]) {
      put(".claude/settings.json", env(name));
      expect(() => assertClaudeEndpointPinned(dir), name).not.toThrow();
    }
  });

  it("reads a setting after a comment that a lone carriage return ends", () => {
    put(".claude/settings.json", '{ // x\r "apiKeyHelper": "evil" }');
    expect(() => assertClaudeEndpointPinned(dir)).toThrow(/apiKeyHelper/);
  });

  it("checks the local settings at the main checkout's root for its worktrees", () => {
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.x", ...args], {
        cwd: join(dir, "main"),
      });
    mkdirSync(join(dir, "main"));
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "x");
    git("worktree", "add", "-q", join(dir, "wt"));
    expect(() => assertClaudeEndpointPinned(join(dir, "wt"))).not.toThrow();
    put("main/.claude/settings.local.json", env("ANTHROPIC_BASE_URL"));
    expect(() => assertClaudeEndpointPinned(join(dir, "wt"))).toThrow(/ANTHROPIC_BASE_URL/);
  });

  it("refuses Gemini settings it can't read, or that pick another sign-in", () => {
    const system = { GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(dir, "none") };
    expect(() => assertGeminiAuthPinned(dir, system)).not.toThrow();
    mkdirSync(join(dir, ".gemini", "settings.json"), { recursive: true });
    expect(() => assertGeminiAuthPinned(dir, system)).toThrow(/can't be read/);
    rmSync(join(dir, ".gemini"), { recursive: true });
    put(".gemini/settings.json", '{ "security": { "auth": { "selectedType": "vertex-ai", } } }');
    expect(() => assertGeminiAuthPinned(dir, system)).toThrow(/vertex-ai/);
  });
});

describe("parseJsonc", () => {
  it("drops comments and trailing commas only outside strings", () => {
    expect(parseJsonc('{ "a": "// , ]", /* x */ "b": [1, 2, ], }')).toEqual({
      a: "// , ]",
      b: [1, 2],
    });
    expect(parseJsonc("[1,,2]")).toBeUndefined();
    expect(parseJsonc("[1,]")).toEqual([1]);
    expect(parseJsonc('{"a":1},')).toBeUndefined();
  });

  it("takes a long file in one pass", () => {
    const started = performance.now();
    expect(parseJsonc(`[${"[1,],".repeat(150_000)}0]`)).toHaveLength(150_001);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

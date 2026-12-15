import type { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionOptions } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AntigravityAdapter,
  ClaudeAdapter,
  CodexAdapter,
  CursorAdapter,
  GeminiAdapter,
  OpenCodeAdapter,
} from "../src";
import { buildQueryOptions } from "../src/claude/options";
import { osSandboxProblem, withSandbox } from "../src/sandbox";

const works = process.platform === "linux" && osSandboxProblem() === null;

let dir: string;
let cwd: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-rishi-claude-sandbox-")));
  cwd = join(dir, "wt");
  mkdirSync(cwd);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function queryOptions(sandbox: boolean, stderr: (s: string) => void = () => {}) {
  const session = SessionOptions.parse({
    sessionId: "s1",
    role: "agent",
    autonomy: "auto",
    cwd,
    env: { CLAUDE_CONFIG_DIR: join(dir, "claude") },
    ...(sandbox ? { sandbox: {} } : {}),
  });
  return buildQueryOptions({
    session,
    executable: withSandbox({ kind: "native", path: "/bin/sh" }, "claude", session),
    canUseTool: async () => ({ behavior: "allow", updatedInput: {} }),
    hooks: {},
    abortController: new AbortController(),
    stderr,
  });
}

describe("Claude Code in the OS sandbox", () => {
  it("is started by the SDK itself without one", () => {
    expect(queryOptions(false).spawnClaudeCodeProcess).toBeUndefined();
  });

  it.skipIf(!works)("starts in it, with its error output still read", async () => {
    let errors = "";
    const spawn = queryOptions(true, (s) => {
      errors += s;
    }).spawnClaudeCodeProcess;
    const child = spawn?.({
      command: "/bin/sh",
      args: [
        "-c",
        `echo x > '${dir}/claude/state' && echo OWN; echo x > ${process.env.HOME}/agent-rishi-leak`,
      ],
      cwd,
      env: { ...process.env },
      signal: new AbortController().signal,
    }) as unknown as EventEmitter & { stdout: EventEmitter };
    let out = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    await new Promise((done) => child.once("close", done));
    expect(out).toBe("OWN\n");
    expect(errors).toMatch(/Read-only file system/);
  });
});

describe("which providers can run in it", () => {
  it("says so for every CLI that keeps its sign-in in a file", () => {
    for (const Provider of [
      ClaudeAdapter,
      CodexAdapter,
      OpenCodeAdapter,
      GeminiAdapter,
      CursorAdapter,
    ]) {
      expect(new Provider().capabilities().osSandbox, Provider.name).toBe(true);
    }
    // Antigravity CLI keeps it in the desktop's keyring, which the sandbox closes.
    expect(new AntigravityAdapter().capabilities().osSandbox).not.toBe(true);
  });
});

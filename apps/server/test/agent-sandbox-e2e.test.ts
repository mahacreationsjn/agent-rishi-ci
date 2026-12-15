import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Project, SessionSnapshot, StartSessionResponse } from "@agent-rishi/contracts";
import { osSandboxProblem } from "@agent-rishi/providers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "../src";
import { removeTree } from "./support/remove-tree";

const TOKEN = "e".repeat(64);
const works = process.platform === "linux" && osSandboxProblem() === null;

let dir: string;
let repo: string;
let server: RunningServer;

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${server.url}/api${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
  return json as T;
}

beforeAll(async () => {
  if (!works) return;
  dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-rishi-sandbox-e2e-")));
  repo = join(dir, "app");
  mkdirSync(join(repo, ".agent-rishi"), { recursive: true });
  // Agent Rishi's own folder is hidden in the sandbox, so writing there fails inside it only.
  const leak = (name: string) =>
    `echo x > ${name}.txt; echo x > '${dir}/data/${name}-leak' || true`;
  writeFileSync(
    join(repo, ".agent-rishi", "project.json"),
    JSON.stringify({ setup: [leak("setup")], checks: [leak("check")] }),
  );
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.x", ...args], { cwd: repo });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "a");
  server = await startServer({
    port: 0,
    dataDir: join(dir, "data"),
    token: TOKEN,
    enableFakeProvider: true,
    waitForRunner: true,
    secrets: "memory",
    checkSetupOnStart: false,
  });
}, 60_000);

afterAll(async () => {
  if (!works) return;
  await server?.close({ stopRunner: true });
  await removeTree(dir);
});

describe.skipIf(!works)(
  "a project with the agent sandbox on, through the server and runner",
  () => {
    async function run(purpose: string): Promise<string> {
      const started = await api<StartSessionResponse>("POST", "/sessions", {
        projectId: server.services.projects.list()[0]?.id,
        provider: "fake",
        purpose,
        workspace: { mode: "worktree" },
        input: { text: "hello", attachments: [] },
        untilChecksPass: true,
      });
      if (started.status !== "started") throw new Error(`Not started: ${started.status}`);
      const id = started.sessionId;
      const deadline = Date.now() + 30_000;
      for (;;) {
        const { session } = await api<SessionSnapshot>("GET", `/sessions/${id}/snapshot`);
        if (existsSync(join(session.cwd, "check.txt"))) return session.cwd;
        if (Date.now() > deadline) throw new Error("the checks never ran");
        await new Promise((r) => setTimeout(r, 100));
      }
    }

    it("runs setup and checks outside one until it is on, and inside one after", async () => {
      const { project } = await api<{ project: Project }>("POST", "/projects", {
        source: { type: "local", path: repo },
      });
      const open = await run("First work");
      expect(existsSync(join(open, "setup.txt"))).toBe(true);
      for (const name of ["setup-leak", "check-leak"]) {
        await expect.poll(() => existsSync(join(dir, "data", name))).toBe(true);
        execFileSync("rm", [join(dir, "data", name)]);
      }

      await api<unknown>("PATCH", `/projects/${project.id}`, { sandboxAgents: true });
      const kept = await run("Second work");
      expect(kept).not.toBe(open);
      expect(existsSync(join(kept, "setup.txt"))).toBe(true);
      expect(existsSync(join(kept, "check.txt"))).toBe(true);
      await new Promise((r) => setTimeout(r, 300));
      expect(existsSync(join(dir, "data", "setup-leak"))).toBe(false);
      expect(existsSync(join(dir, "data", "check-leak"))).toBe(false);
    }, 90_000);
  },
);

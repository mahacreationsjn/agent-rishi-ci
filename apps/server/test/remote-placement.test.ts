import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { AGENT_RISHI_VERSION, type ExecutionTarget } from "@agent-rishi/contracts";
import { FakeProvider, type ProviderAdapter } from "@agent-rishi/providers";
import { type RunningRunner, startRunner } from "@agent-rishi/runner";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunningServer, type StartServerOptions, startServer } from "../src";
import type { RemoteTargetAdapter } from "../src/execution/remote-adapter";
import { type Exec, runTool } from "../src/services/exec";
import { waitUntil } from "./support/harness";
import { startInProcessLink } from "./support/in-process-link";
import { removeTree } from "./support/remove-tree";

/**
 * Sessions in WSL and SSH targets (`docs/remote-runners.md` §8): one runner per project on the
 * target, shared by its sessions. The target is scripted: its runner runs in this process, in
 * the folder the server chose for it, and its link starts it when it isn't running. A target is a
 * Linux machine and this one plays it, so the sessions aren't run on Windows: its paths are refused.
 */

const TOKEN = "e".repeat(64);
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
const gitOnly: Exec = (command, args, opts) =>
  command === "git"
    ? runTool(command, args, opts)
    : Promise.resolve({
        code: null,
        stdout: "",
        stderr: "",
        notFound: true,
        timedOut: false,
        path: null,
      });

/** An SSH host without SSH: `openLink` starts a runner in the home it is given. */
class ScriptedTarget implements RemoteTargetAdapter {
  readonly kind = "ssh" as const;
  homes: string[] = [];
  hosts: string[] = [];
  version = AGENT_RISHI_VERSION;
  problem: string | null = null;
  /** How long a link takes to reach its runner. */
  linkDelayMs = 0;
  /** The CLIs it has besides the scripted one. */
  adapters: ProviderAdapter[] = [];
  readonly runners = new Map<string, Promise<RunningRunner>>();

  async detect(target: ExecutionTarget) {
    return {
      available: this.problem === null,
      code: this.problem ? ("unreachable" as const) : ("ok" as const),
      version: "0.0.0",
      reason: this.problem,
      fix: null,
      capability: {
        status: "degraded" as const,
        isolationLevel: "app_guard_only" as const,
        platform: "linux" as const,
        mechanism: null,
        limitations: [target.name],
        reason: null,
      },
    };
  }

  async prepare() {
    if (this.problem) throw new Error(this.problem);
    return { version: this.version };
  }

  openLink(target: ExecutionTarget, home: string) {
    return {
      kind: "exec" as const,
      start: () => {
        this.homes.push(home);
        this.hosts.push(target.ssh?.host ?? "");
        mkdirSync(home, { recursive: true });
        if (!this.runners.has(home)) {
          this.runners.set(
            home,
            startRunner({
              home,
              enableFakeProvider: true,
              adapters: this.adapters,
              builtinProviders: false,
              backend: "ssh",
              onShutdown: () => void this.runners.delete(home),
            }),
          );
        }
        const delay = new Promise((resolve) => setTimeout(resolve, this.linkDelayMs));
        return startInProcessLink(home, Promise.all([this.runners.get(home), delay]));
      },
    };
  }

  async close() {
    for (const runner of this.runners.values()) await (await runner).close();
    this.runners.clear();
  }
}

let base: string;
let work: string;
let bare: string;
let root: string;
let target: ScriptedTarget;
let server: RunningServer;
let projectId: string;
let targetId: string;

function options(): StartServerOptions {
  return {
    port: 0,
    dataDir: join(base, "server"),
    token: TOKEN,
    runner: false,
    enableFakeProvider: true,
    secrets: "memory",
    checkSetupOnStart: false,
    userHome: join(base, "server"),
    exec: gitOnly,
    github: { sync: false },
    sandboxConnectTimeoutMs: 10_000,
    executionBackends: { ssh: target },
  };
}

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(`${server.url}/api${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const session = (id: string) => server.services.sessionRepo.get(id);
const records = () => server.runners.list().filter((r) => r.backend === "ssh");

async function start(text: string, extra: Record<string, unknown> = {}): Promise<string> {
  const started = await api("POST", "/sessions", {
    projectId,
    provider: "fake",
    purpose: text,
    input: { text, attachments: [] },
    ...extra,
  });
  expect(started.body.status).toBe("started");
  const id = started.body.sessionId as string;
  await waitUntil(() => ["idle", "failed"].includes(session(id).status));
  return id;
}

/** Every assistant reply the session completed, joined. */
function replies(id: string): string {
  return server.store
    .listAfter(0, 100_000, [id])
    .filter((e) => e.type === "agent.item.completed")
    .map((e) => (e.payload as { item?: { kind?: string; text?: string } }).item)
    .map((item) => (item?.kind === "assistant_message" ? item.text : ""))
    .join("\n");
}

const say = (id: string, text: string, attachments: unknown[] = []) =>
  api("POST", `/sessions/${id}/messages`, { input: { text, attachments } });

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "agent-rishi-remote-"));
  [bare, work, root] = ["origin", "app", "workspaces"].map((n) => join(base, n)) as [
    string,
    string,
    string,
  ];
  for (const dir of [bare, work, root]) mkdirSync(dir);
  git(bare, "init", "-q", "--bare", "-b", "main");
  git(work, "init", "-q", "-b", "main");
  git(work, "config", "user.name", "Test");
  git(work, "config", "user.email", "test@example.com");
  writeFileSync(join(work, "README.md"), "# remote\n");
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "initial");
  git(work, "remote", "add", "origin", bare);
  git(work, "push", "-q", "origin", "main");
  target = new ScriptedTarget();
  server = await startServer(options());
  const { project } = await server.services.projects.create({
    source: { type: "local", path: work },
  });
  projectId = project.id;
  targetId = server.services.executionTargets.create({
    name: "Box",
    kind: "ssh",
    workspaceRoot: root,
    ssh: {
      host: "box",
      port: 22,
      username: "dev",
      identityFile: null,
      knownHostFingerprint: null,
      runnerBinary: "agent-rishi",
    },
  }).id;
  const patched = await api("PATCH", `/projects/${projectId}`, { execution: { targetId } });
  expect(patched.body).toMatchObject({ execution: { backend: "ssh", targetId } });
}, 30_000);

afterEach(async () => {
  await server.close();
  await target.close();
  await removeTree(base);
});

describe.skipIf(process.platform === "win32")("sessions in a WSL or SSH target", () => {
  it("run on one runner per project, in clones under the workspace root", async () => {
    const first = await start("one");
    const second = await start("two");
    expect(replies(first)).toContain("one");
    expect(replies(second)).toContain("two");

    const [record, ...more] = records();
    expect(more).toEqual([]);
    expect(record).toMatchObject({ projectId, sessionId: null, state: "connected" });
    const { slug } = server.services.projects.get(projectId);
    const home = join(root, `${slug}--${projectId.slice(0, 8)}`, `.runner-${targetId}`);
    expect(record?.sandboxRef).toBe(`${targetId}:${home}`);
    for (const id of [first, second]) {
      expect(session(id).runnerId).toBe(record?.runnerId);
      expect(relative(join(home, "ws"), session(id).cwd)).not.toMatch(/^\.\./);
      expect(git(session(id).cwd, "remote", "get-url", "origin")).toBe(bare);
    }
    expect(session(first).cwd).not.toBe(session(second).cwd);
  });

  it("use the project's own workspace root when it has one", async () => {
    const own = join(base, "elsewhere");
    await api("PATCH", `/projects/${projectId}`, {
      execution: { targetId, workspaceRootOverride: own },
    });
    const id = await start("here");
    expect(relative(own, session(id).cwd)).not.toMatch(/^\.\./);
  });

  it("send attached files to the runner's own disk", async () => {
    const id = await start("first");
    const data = Buffer.from("the notes").toString("base64");
    await say(id, "read this", [
      { type: "file", path: "notes.txt", source: { type: "base64", data } },
    ]);
    const folder = join(target.homes[0] as string, "artifacts", id);
    const sent = () =>
      existsSync(folder) &&
      readdirSync(folder, { recursive: true }).find((f) => String(f).endsWith("notes.txt"));
    await waitUntil(() => !!sent());
    expect(readFileSync(join(folder, String(sent())), "utf8")).toBe("the notes");
    // The transcript still finds the stored file.
    await waitUntil(() => replies(id).includes("read this"));
    const thread = encodeURIComponent(session(id).rootThreadId ?? "");
    const { body } = await api("GET", `/sessions/${id}/threads/${thread}/items`);
    expect(JSON.stringify(body)).toContain('"type":"artifact"');
  });

  it("continue after the server, and then the runner, restarted", async () => {
    const id = await start("before");
    const runnerId = session(id).runnerId;
    await server.close();
    await target.close();
    server = await startServer(options());
    await server.services.sandboxes.reattached;
    await waitUntil(() => records()[0]?.state === "connected");
    await say(id, "after");
    await waitUntil(() => replies(id).includes("after"));
    expect(session(id).runnerId).toBe(runnerId);
  });

  it("lose only their clone when archived; the last one stops the runner", async () => {
    const first = await start("one");
    const second = await start("two");
    const { cwd } = session(first);
    writeFileSync(join(cwd, "draft.md"), "not committed\n");
    const kept = await server.services.worktreeCleanup.archive(first);
    expect(kept.worktree.status).toBe("kept_changes");
    expect(existsSync(cwd)).toBe(true);

    const removed = await server.services.worktreeCleanup.archive(first, { force: true });
    expect(removed.worktree).toMatchObject({ status: "removed" });
    expect(existsSync(cwd)).toBe(false);
    expect(existsSync(session(second).cwd)).toBe(true);
    expect(records()[0]?.state).toBe("connected");

    await server.services.worktreeCleanup.archive(second);
    await waitUntil(() => target.runners.size === 0);

    // Its runner comes back for the next session, and for one that is shown again.
    const third = await start("three");
    expect(replies(third)).toContain("three");
    server.services.worktreeCleanup.unarchive(first);
    const { branch } = session(first);
    await say(first, "again");
    await waitUntil(() => replies(first).includes("again"));
    expect(session(first)).toMatchObject({ cwd, branch });
    expect(records()).toHaveLength(1);
  });

  it("move to a CLI that is ready there when the one settings name isn't", async () => {
    const windows =
      "This is the Windows OpenCode (/mnt/c/x/opencode), which can't be used from WSL";
    class Missing extends FakeProvider {
      override async detect() {
        const fix = { kind: "install", command: "npm install -g x" } as const;
        const issues = [{ code: "detect_failed" as const, message: `${windows}.`, fix }];
        return { ...(await super.detect()), providerId: "opencode", loggedIn: null, issues };
      }
      override async openSession(): Promise<never> {
        throw new Error(windows);
      }
    }
    const named = { id: "opencode", displayName: "OpenCode" };
    target.adapters = [Object.assign(new Missing(), named) as ProviderAdapter];
    server.services.settings.update({
      providers: { agent: { provider: "opencode", model: "opencode/free" } },
      routing: {
        agent: [
          { source: "sign-in:opencode", model: "opencode/free" },
          { source: "sign-in:fake", model: null },
        ],
      },
    });
    const left = await start("left to settings", { provider: undefined });
    expect(session(left)).toMatchObject({ provider: "fake", status: "idle" });
    expect(replies(left)).toContain("left to settings");
    const { body } = await api("GET", `/sessions/${left}`);
    expect(JSON.stringify(body)).toContain(windows);

    // A CLI someone named is theirs to put right.
    const own = await start("named", { provider: "opencode" });
    expect(session(own)).toMatchObject({ provider: "opencode", status: "failed" });

    server.services.settings.update({ providers: { autoSwitchOnLimit: false } });
    const off = await start("switching is off", { provider: undefined });
    expect(session(off)).toMatchObject({ provider: "opencode", status: "failed" });
  });

  it("fail naming the reason when the target can't be used, and start over later", async () => {
    target.problem = "Cannot reach SSH host box";
    const id = await start("never runs");
    expect(session(id)).toMatchObject({ status: "failed", runnerId: null });
    const item = server.services.inbox.list().find((i) => i.sessionId === id);
    expect(item?.body).toContain("Cannot reach SSH host box");
    target.problem = null;
    await say(id, "now it works");
    await waitUntil(() => replies(id).includes("now it works"));
  });

  it("never run on the host a target named before it was edited", async () => {
    const edit = () =>
      api("PATCH", `/execution/targets/${targetId}`, {
        ssh: { ...server.services.executionTargets.get(targetId).ssh, host: "new-box" },
      });
    const prepare = target.prepare.bind(target);
    // The user edits the target while the old host is still being looked at.
    target.prepare = async () => {
      target.prepare = prepare;
      const ready = await prepare();
      await edit();
      return ready;
    };
    const id = await start("one");
    expect(target.hosts).not.toContain("box");
    if (session(id).status === "failed") await say(id, "again");
    await waitUntil(() => target.hosts.length > 0);
    expect(new Set(target.hosts)).toEqual(new Set(["new-box"]));
  });

  it("fail when their provider isn't on the target", async () => {
    const id = await start("needs codex", { provider: "codex" });
    expect(session(id)).toMatchObject({ status: "failed", runnerId: null });
    const item = server.services.inbox.list().find((i) => i.sessionId === id);
    expect(item?.body).toContain("codex isn't available in Box");
  });

  it("get a new runner when the old one's folder was deleted and nothing needs it", async () => {
    const id = await start("one");
    const home = target.homes[0] as string;
    await server.services.worktreeCleanup.archive(id);
    await waitUntil(() => target.runners.size === 0);
    await removeTree(home);
    const next = await start("two");
    expect(replies(next)).toContain("two");
  });

  it("go on after a turn was cut off by the runner's death", async () => {
    const id = await start("one");
    const long = Array.from({ length: 400 }, (_, i) => `w${i}`).join(" ");
    await say(id, long);
    await waitUntil(() => session(id).status === "running");
    await target.close();
    // The next link starts the runner again, and the session is picked up on it.
    await waitUntil(() => session(id).status === "idle");
    await say(id, "still here");
    await waitUntil(() => replies(id).includes("still here"));
  });

  it("can't be compared: each has a clone of its own", async () => {
    const [first, second] = [await start("one"), await start("two")];
    expect(server.runners.forSession(first)).toBe(server.runners.forSession(second));
    const against = { kind: "compare" as const, sessionId: second };
    await expect(server.services.workbench.diff(first, against)).rejects.toMatchObject({
      code: "compare_other_runner",
    });
  });

  it("run in a target that was deleted and added again", async () => {
    await server.services.worktreeCleanup.archive(await start("one"));
    await api("PATCH", `/projects/${projectId}`, { execution: { targetId: "local" } });
    const { id: _id, ...same } = server.services.executionTargets.get(targetId) as ExecutionTarget;
    expect((await api("DELETE", `/execution/targets/${targetId}`)).status).toBe(200);
    const { name, kind, workspaceRoot, ssh } = same;
    const again = await api("POST", "/execution/targets", { name, kind, workspaceRoot, ssh });
    const added = (again.body.target as ExecutionTarget).id;
    await api("PATCH", `/projects/${projectId}`, { execution: { targetId: added } });
    expect(replies(await start("two"))).toContain("two");
  });

  it("run on either machine when the target points at another one and back", async () => {
    const id = await start("one");
    const state = join(target.homes[0] as string, "runner");
    const swap = async (from: string, to: string) => {
      await waitUntil(() => target.runners.size === 0);
      renameSync(state, `${state}-${from}`);
      if (existsSync(`${state}-${to}`)) renameSync(`${state}-${to}`, state);
    };
    await server.services.worktreeCleanup.archive(id);
    await swap("a", "b");
    const other = await start("two");
    expect(session(other).runnerId).not.toBe(session(id).runnerId);
    await server.services.worktreeCleanup.archive(other);
    await swap("b", "a");
    expect(session(await start("three")).runnerId).toBe(session(id).runnerId);
  });

  it("are archived without their clone when the machine is another one now", async () => {
    const id = await start("one");
    await server.close();
    await target.close();
    await removeTree(join(target.homes[0] as string, "runner"));
    server = await startServer(options());
    const { worktree } = await server.services.worktreeCleanup.archive(id);
    expect(worktree.status).toBe("none");
    expect(worktree.message).toContain("another runner");
    await waitUntil(() => target.runners.size === 0);
  });

  it("keep their clone while the target can't be reached, forced or not", async () => {
    const id = await start("one");
    target.problem = "Cannot reach SSH host box";
    await server.close();
    await target.close();
    server = await startServer(options());
    for (const force of [false, true]) {
      const { worktree } = await server.services.worktreeCleanup.archive(id, { force });
      expect(worktree.status).toBe("failed");
      expect(worktree.message).toContain("Cannot reach SSH host box");
    }
    expect(existsSync(session(id).cwd)).toBe(true);
    expect(session(id).worktreeRemovedAt).toBeNull();
    target.problem = null;
    const { worktree } = await server.services.worktreeCleanup.archive(id);
    expect(worktree.status).toBe("removed");
  });

  it("take a message while the server is still linking to the target again", async () => {
    const id = await start("before");
    await server.close();
    await target.close();
    server = await startServer(options());
    expect((await say(id, "right away")).status).toBe(200);
    await waitUntil(() => replies(id).includes("right away"));
  });

  it("say so when another machine answers for the target they ran on", async () => {
    const id = await start("one");
    const runnerId = session(id).runnerId;
    await server.close();
    await target.close();
    await removeTree(join(target.homes[0] as string, "runner"));
    server = await startServer(options());
    const refused = await say(id, "after");
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain("Box has another runner");
    expect(session(id).runnerId).toBe(runnerId);
  });

  it("get the CLI's new version after it was upgraded on the target", async () => {
    const id = await start("one");
    const before = await target.runners.get(target.homes[0] as string);
    await server.close();
    target.version = "99.0.0";
    // The message comes while the server isn't linked to the new runner yet. It waits for that
    // link only, also when the new runner calls itself another version than the CLI does.
    target.linkDelayMs = 500;
    server = await startServer(options());
    await waitUntil(() => target.homes.length > 2);
    expect(await target.runners.get(target.homes[0] as string)).not.toBe(before);
    const asked = Date.now();
    await say(id, "after");
    await waitUntil(() => replies(id).includes("after"));
    expect(Date.now() - asked).toBeLessThan(15_000);
  });

  it("use a target's new settings for a runner that is in use", async () => {
    await start("one");
    const ssh = server.services.executionTargets.get(targetId)?.ssh;
    target.hosts = [];
    const patched = await api("PATCH", `/execution/targets/${targetId}`, {
      ssh: { ...ssh, host: "box2" },
    });
    expect(patched.status).toBe(200);
    await waitUntil(() => target.hosts.includes("box2") && records()[0]?.state === "connected");
  });

  it("keep their target from being deleted", async () => {
    const id = await start("one");
    await api("PATCH", `/projects/${projectId}`, { execution: { targetId: "local" } });
    const refused = await api("DELETE", `/execution/targets/${targetId}`);
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain("target_has_sessions");
    await server.services.worktreeCleanup.archive(id);
    expect((await api("DELETE", `/execution/targets/${targetId}`)).status).toBe(200);
  });
});

describe("switching a project to a WSL or SSH target", () => {
  it("needs an origin to clone from, and a target that works", async () => {
    await api("PATCH", `/projects/${projectId}`, { execution: { targetId: "local" } });
    target.problem = "Cannot reach SSH host box";
    const down = await api("PATCH", `/projects/${projectId}`, { execution: { targetId } });
    expect(down.status).toBe(400);
    expect(JSON.stringify(down.body)).toContain("Cannot reach SSH host box");
    target.problem = null;
    git(work, "remote", "remove", "origin");
    const none = await api("PATCH", `/projects/${projectId}`, { execution: { targetId } });
    expect(none.status).toBe(400);
    expect(JSON.stringify(none.body)).toContain("origin");
  });

  it("refuses a workspace root for a target that has none", async () => {
    const res = await api("PATCH", `/projects/${projectId}`, {
      execution: { targetId: "local", workspaceRootOverride: "/srv/x" },
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("invalid_workspace_root");
  });
});

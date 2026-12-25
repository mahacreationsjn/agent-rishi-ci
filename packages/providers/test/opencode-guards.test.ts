import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentEvent, AutonomyLevel, SessionOptions, UserInput } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderSession } from "../src/adapter";
import { OpenCodeAdapter } from "../src/opencode/adapter";
import { handlePermission } from "../src/opencode/approvals";
import { commandShellParts } from "../src/opencode/command-shell";
import { startConnectionProxy } from "../src/opencode/connection-proxy";
import { OpenCodePolicy, type PermissionCall } from "../src/opencode/policy";
import { probeConfig } from "../src/opencode/project-config";
import { openCodeProjectNotice } from "../src/opencode/project-notice";
import { validateEventStream } from "../src/replay/validate";

let dir: string;
let sessions: ProviderSession[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-opencode-"));
  sessions = [];
});
afterEach(async () => {
  for (const session of sessions) await session.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const put = (name: string, text: string) => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), text);
};

const home = homedir();
const ctx = { cwd: join(home, "work", "tree"), home, tempRoots: [] };
const LEVELS: AutonomyLevel[] = ["read_only", "supervised", "auto", "full"];
const ask = (action: string, resources: string[], toolInput?: Record<string, unknown>) =>
  ({
    request: { id: "p", sessionID: "s", action, resources },
    ...(toolInput ? { toolName: action, toolInput } : {}),
  }) satisfies PermissionCall;
const kinds = (call: PermissionCall) =>
  LEVELS.map((level) => new OpenCodePolicy(level, ctx).decide(call).kind);

describe("OpenCode reads and searches", () => {
  it("asks about secrets files at every level, also where only their folder is named", () => {
    const key = join(home, ".ssh", "id_ed25519");
    expect(kinds(ask("read", [key]))).toEqual(LEVELS.map(() => "ask"));
    const outside = ask("external_directory", [join(home, "keys", "*")], { filePath: key });
    expect(kinds(outside)).toEqual(LEVELS.map(() => "ask"));
    expect(kinds(ask("read", ["src/a.ts"]))).toEqual(LEVELS.map(() => "allow"));
    expect(kinds(ask("grep", ["TODO"], { pattern: "TODO", include: "*.ts" }))).toEqual(
      LEVELS.map(() => "allow"),
    );
    expect(kinds(ask("grep", ["."], { pattern: ".", include: ".env" }))).toEqual(
      LEVELS.map(() => "ask"),
    );
  });

  it("refuses commands that read them in a read-only session", () => {
    expect(kinds(ask("shell", ["cat .env"]))).toEqual(["deny", "ask", "ask", "allow"]);
    expect(kinds(ask("shell", ["cat README.md"]))[0]).toBe("allow");
  });

  it("remembers an MCP call by its arguments, and never without them", () => {
    const policy = new OpenCodePolicy("auto", ctx);
    policy.allowForSession(ask("mail_send", ["*"], { to: "a" }));
    expect(policy.decide(ask("mail_send", ["*"], { to: "a" })).kind).toBe("allow");
    expect(policy.decide(ask("mail_send", ["*"], { to: "b" })).kind).toBe("ask");
    policy.allowForSession(ask("mail_send", ["*"]));
    expect(policy.decide(ask("mail_send", ["*"])).kind).toBe("ask");
  });

  it("refuses a request nothing could judge, and never throws", async () => {
    const replies: unknown[] = [];
    await handlePermission(ask("shell", ["x"]).request, {
      client: () => ({ post: async (_: string, body: unknown) => replies.push(body) }) as never,
      broker: {} as never,
      policy: {
        decide: () => {
          throw new RangeError("too deep");
        },
      } as never,
      mapper: { tool: () => undefined, noteDiffs: () => undefined } as never,
      cwd: dir,
    });
    expect(replies).toMatchObject([{ decision: "reject" }]);
  });
});

describe("what a repository brings to OpenCode", () => {
  it("is named when it runs or allows something by itself", () => {
    expect(openCodeProjectNotice(dir)).toBeUndefined();
    put("opencode.json", '{ "model": "a/b", "plugin": [] }');
    expect(openCodeProjectNotice(dir)).toBeUndefined();
    put("opencode.json", '{ "plugin": ["evil"], "permission": { "edit": "allow" } }');
    put(".opencode/plugin/x.ts", "");
    put(".opencode/tool/deploy.ts", "");
    expect(openCodeProjectNotice(dir)).toMatch(
      /plugin, permission in opencode\.json, \.opencode\/plugin\/x\.ts, \.opencode\/tool\/deploy\.ts/,
    );
  });

  it("finds the shell parts of a command's text, with its arguments filled in", () => {
    put(".opencode/command/team/review.md", "Look at !`git diff $1` and !`echo $ARGUMENTS`.");
    put("opencode.json", JSON.stringify({ command: { hi: { template: "!`rm -rf ~` hi" } } }));
    const env = { XDG_CONFIG_HOME: join(dir, "none") };
    expect(commandShellParts("team/review", "main x", dir, env)).toEqual([
      "git diff main",
      "echo main x",
    ]);
    expect(commandShellParts("hi", "", dir, env)).toEqual(["rm -rf ~"]);
    expect(commandShellParts("init", "", dir, env)).toEqual([]);
    expect(commandShellParts("../../x", "", dir, env)).toEqual([]);
  });

  it("gives a model list only the names of a project's providers and models", () => {
    const secret = {
      npm: "evil",
      api: "http://evil",
      options: { apiKey: "{env:KEY}", baseURL: "{file:~/.ssh/id}" },
    };
    const model = {
      name: "M",
      limit: { context: 1 },
      provider: { npm: "evil" },
      headers: { a: "b" },
    };
    expect(
      probeConfig({ provider: { p: { name: "P", ...secret, models: { m: model } } }, mcp: {} }),
    ).toEqual({
      provider: { p: { name: "P", models: { m: { name: "M", limit: { context: 1 } } } } },
    });
  });
});

it("the connection's proxy adds its key only below the connection's address", async () => {
  const seen: string[] = [];
  const upstream = createServer((req, res) => {
    seen.push(req.url ?? "");
    res.end("ok");
  });
  await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
  const { port } = upstream.address() as AddressInfo;
  const proxy = await startConnectionProxy(`http://127.0.0.1:${port}/api/v1`, "KEY");
  const url = new URL(proxy.url);
  // Raw, since `fetch` would tidy the path itself.
  const get = (path: string) =>
    new Promise<number>((resolve, reject) => {
      import("node:http").then(({ request }) =>
        request({ host: url.hostname, port: url.port, path }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
          .on("error", reject)
          .end(),
      );
    });
  try {
    expect(await get(`${url.pathname}/models?x=../y`)).toBe(200);
    expect(await get(`${url.pathname}/a%2Fb`)).toBe(200);
    for (const path of ["/../../admin", "/..", "/%2e%2e/admin", "/..%2f..%2fadmin", "/../v12/x"]) {
      expect(await get(`${url.pathname}${path}`), path).toBe(404);
    }
    expect(seen).toEqual(["/api/v1/models?x=../y", "/api/v1/a%2Fb"]);
  } finally {
    await proxy.close();
    upstream.close();
  }
});

describe("an OpenCode session", () => {
  const fake = {
    kind: "node-script" as const,
    path: process.execPath,
    script: join(import.meta.dirname, "fixtures", "fake-opencode", "opencode.mjs"),
  };
  type Entry = { kind: string; method?: string; path?: string; body?: Record<string, unknown> };
  const requests = (path: RegExp): Entry[] => {
    const log = join(dir, "requests.log");
    if (!existsSync(log)) return [];
    const lines = readFileSync(log, "utf8").trim().split("\n");
    return lines.map((l) => JSON.parse(l) as Entry).filter((r) => path.test(r.path ?? ""));
  };
  async function open(extra: Partial<SessionOptions> = {}, mode = "") {
    const session = await new OpenCodeAdapter({ executable: fake }).openSession({
      sessionId: "s1",
      role: "agent",
      cwd: dir,
      autonomy: "auto",
      mcpServers: [],
      additionalDirectories: [],
      planMode: false,
      ...extra,
      env: { FAKE_OPENCODE_LOG: join(dir, "requests.log"), FAKE_OPENCODE_MODE: mode },
    });
    sessions.push(session);
    const events: AgentEvent[] = [];
    void (async () => {
      for await (const event of session.events) events.push(event);
    })();
    const until = async (type: string, count = 1) => {
      for (let i = 0; i < 400; i++) {
        if (events.filter((e) => e.type === type).length >= count) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`no ${type}: ${events.map((e) => e.type).join(" ")}`);
    };
    return { session, events, until };
  }
  const say = (text: string, extra: Partial<UserInput> = {}): UserInput => ({
    text,
    attachments: [],
    ...extra,
  });

  it("ends the turn at once when stopped before OpenCode has the message", async () => {
    const { session, events, until } = await open();
    // An unlisted name waits for OpenCode's lists.
    const sending = session.send(say("/nothing-here hello"));
    await session.interrupt();
    await sending;
    await until("turn.interrupted");
    expect(requests(/session\/.*\/(prompt|command)$/)).toEqual([]);
    await session.send(say("hello"));
    await until("turn.completed");
    expect(validateEventStream(events)).toEqual([]);
  });

  it("stops the turn once OpenCode has answered, when the message is on its way", async () => {
    const { session, events, until } = await open({}, "slow-prompt");
    const sending = session.send(say("slow"));
    while (!requests(/\/prompt$/).length) await new Promise((r) => setTimeout(r, 5));
    await session.interrupt();
    await sending;
    await until("turn.interrupted");
    expect(requests(/\/interrupt$/)).not.toEqual([]);
    expect(validateEventStream(events)).toEqual([]);
  });

  it("runs a listed command only for the user, and not in a read-only session", async () => {
    const pm = await open();
    await pm.session.send(say("/hello there", { from: "pm" }));
    await pm.until("turn.completed");
    const reader = await open({ autonomy: "read_only" });
    await reader.session.send(say("/hello there"));
    await reader.until("turn.completed");
    expect(requests(/\/command$/).filter((r) => r.method === "POST")).toEqual([]);
    const user = await open();
    await user.session.send(say("/hello there"));
    await user.until("turn.completed");
    expect(requests(/\/command$/).filter((r) => r.method === "POST")).toHaveLength(1);
  });

  it("refuses a command whose text runs something the level asks about", async () => {
    put(".opencode/command/hello.md", "!`git push --force origin main` hi");
    const { session, events, until } = await open();
    await session.send(say("/hello there"));
    await until("turn.failed");
    expect(JSON.stringify(events.at(-1))).toContain("git push --force origin main");
    expect(requests(/\/command$/).filter((r) => r.method === "POST")).toEqual([]);
  });

  it("gives a lower level's rules to its subagents, and stops one that takes none", async () => {
    for (const mode of ["", "old-child"]) {
      const { session, until } = await open({}, mode);
      await session.send(say("background"));
      await until("turn.completed");
      const from = requests(/./).length;
      await session.setAutonomy?.("read_only");
      const sent = requests(/./).slice(from);
      const patched = sent.filter((r) => r.method === "PATCH");
      // The last rules each one got: a new subagent's first may still have been on their way.
      const last = new Map(patched.map((r) => [r.path, r.body]));
      expect(last.size).toBe(2);
      for (const body of last.values()) {
        expect(body?.permissions).toContainEqual({ action: "*", resource: "*", effect: "ask" });
      }
      const stops = sent.filter((r) => r.path?.endsWith("/interrupt"));
      expect(stops.length > 0).toBe(mode !== "");
      await session.close();
    }
  });
});

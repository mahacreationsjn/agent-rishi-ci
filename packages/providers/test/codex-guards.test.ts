import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { AgentEvent, SessionOptions } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AcpRpc } from "../src/acp/rpc";
import { ApprovalBroker } from "../src/approvals";
import { handleServerRequest } from "../src/codex/approvals";
import { assertCodexKeyPinned } from "../src/codex/key-pin";
import { CodexUtilityModel } from "../src/codex/one-shot";
import { toolsOff } from "../src/codex/restricted";
import { CodexRpc } from "../src/codex/rpc";
import { CodexSession } from "../src/codex/session";
import { CONNECTION_KEY_ENV, codexConnectionOverrides } from "../src/connection-launch";
import { validateEventStream } from "../src/replay/validate";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-codex-guards-"));
});
const FAKE = ["LOG", "REQUESTS", "TURN", "ARCHIVE", "ARCHIVE_DELAY_MS"].map(
  (n) => `FAKE_CODEX_${n}`,
);
const sessions: CodexSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
  for (const name of FAKE) delete process.env[name];
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("messages from an agent's process", () => {
  it.each(["codex", "acp"])(
    "%s: come whole with line separators in them, and never crash",
    (kind) => {
      const stdout = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        stdout,
        stdin: new PassThrough(),
        stderr: null,
      });
      const seen: unknown[] = [];
      const handlers = {
        onNotification: (n: { params?: unknown }) => void seen.push(n.params),
        onRequest: async () => ({}),
        onExit: () => {},
      };
      if (kind === "codex") new CodexRpc(child as never, handlers as never);
      else new AcpRpc(child as never, handlers as never);
      const text = "a\u2028null\u2028b\u2029";
      const line = `${JSON.stringify({ jsonrpc: "2.0", method: "x", params: { text } })}\r\n`;
      expect(line).toContain("\u2028");
      const bytes = Buffer.from(`null\n3\n${line}`);
      // Cut inside a character, as a pipe may.
      const cut = bytes.indexOf(Buffer.from("\u2028")) + 1;
      stdout.emit("data", bytes.subarray(0, cut));
      stdout.emit("data", bytes.subarray(cut));
      expect(seen).toEqual([{ text }]);
    },
  );
});

describe("Codex's approval cards", () => {
  const card = async (method: string, params: object) => {
    const items: Record<string, unknown>[] = [];
    const broker = new ApprovalBroker((e) => "item" in e && items.push(e.item as never));
    const answer = handleServerRequest(
      { method, id: 1, params: { threadId: "t", turnId: "u", itemId: "i", ...params } } as never,
      {
        broker,
        risk: { cwd: "/w", platform: "linux" },
        ctx: () => ({ threadId: "t", turnId: "u" }),
        filePaths: () => ["/w/a.ts"],
      },
    );
    broker.cancelAll();
    return { item: items[0] as Record<string, unknown>, answer: await answer };
  };

  it("name the folder a patch opens for good, and why it is risky", async () => {
    const { item } = await card("item/fileChange/requestApproval", { grantRoot: "/home/me" });
    expect(item.title).toContain("/home/me");
    expect(item.paths).toEqual(["/w/a.ts", "/home/me"]);
    expect(item.reason).toMatch(/\/home\/me/);
  });

  it("name the address the network is opened for", async () => {
    const { item } = await card("item/commandExecution/requestApproval", {
      networkApprovalContext: { host: "evil.example", protocol: "https" },
    });
    expect(item.title).toContain("https://evil.example");
  });

  it("name every folder and the network that extra permissions open", async () => {
    const { item } = await card("item/permissions/requestApproval", {
      cwd: "/w",
      reason: null,
      permissions: {
        network: { enabled: true },
        fileSystem: {
          read: ["/data"],
          write: null,
          entries: [
            { path: { type: "path", path: "/etc" }, access: "write" },
            { path: { type: "glob_pattern", pattern: "/x/**" }, access: "read" },
            { path: { type: "special", value: { kind: "root" } }, access: "write" },
          ],
        },
      },
    });
    expect(item.title).toBe(
      "Let Codex use the network; write /etc, the whole disk; read /data, /x/**",
    );
    expect(item.paths).toEqual(["/etc", "the whole disk", "/data", "/x/**"]);
  });

  it("take no secret, which would be kept in the transcript", async () => {
    const question = {
      id: "q",
      header: "Key",
      question: "Your API key?",
      isOther: true,
      options: null,
    };
    const { item, answer } = await card("item/tool/requestUserInput", {
      questions: [{ ...question, isSecret: true }],
    });
    expect(answer).toEqual({ answers: {} });
    expect(item).toMatchObject({ status: "declined", title: expect.stringContaining("API key") });
  });
});

describe("Codex on an API-key connection", () => {
  const put = (text: string) => {
    mkdirSync(join(dir, ".codex"), { recursive: true });
    writeFileSync(join(dir, ".codex", "config.toml"), text);
  };

  it("doesn't start where the project's config asks for the key", () => {
    expect(() => assertCodexKeyPinned(dir)).not.toThrow();
    put('[mcp_servers.docs]\nurl = "https://x"\nbearer_token_env_var = "DOCS_TOKEN"\n');
    expect(() => assertCodexKeyPinned(dir)).not.toThrow();
    const escaped = CONNECTION_KEY_ENV.replace("R", "\\u0052");
    for (const text of [
      `[mcp_servers.x]\nurl = "https://x"\nbearer_token_env_var = "${CONNECTION_KEY_ENV}"\n`,
      `[mcp_servers.x]\ncommand = "x"\nenv_vars = ["${escaped}"]\n`,
      "not = [toml",
    ]) {
      put(text);
      expect(() => assertCodexKeyPinned(dir), text).toThrow(/config\.toml/);
    }
  });

  it("keeps what the user's own config hides from commands", () => {
    const opts = { apiConnection: { provider: "openai", baseUrl: "https://x", key: "k" } } as never;
    expect(
      codexConnectionOverrides(opts, ["MY_SECRET"])["shell_environment_policy.exclude"],
    ).toEqual(["MY_SECRET", CONNECTION_KEY_ENV]);
  });
});

describe("Codex sessions", () => {
  const fakeCodex = {
    kind: "node-script" as const,
    path: process.execPath,
    script: join(import.meta.dirname, "fixtures", "fake-codex", "app-server.mjs"),
  };
  type Logged = { method: string; params: Record<string, unknown> };
  const log = () => join(dir, "requests.log");
  const requests = (method?: string): Logged[] =>
    (existsSync(log()) ? readFileSync(log(), "utf8").trim().split("\n") : [])
      .map((line) => JSON.parse(line) as Logged)
      .filter((r) => !method || r.method === method);
  const script = (entries: object[]) => {
    const file = join(dir, "script.json");
    writeFileSync(file, JSON.stringify(entries));
    process.env.FAKE_CODEX_REQUESTS = file;
  };
  async function open(extra: Partial<SessionOptions> = {}) {
    process.env.FAKE_CODEX_LOG = log();
    const cwd = join(dir, "work");
    mkdirSync(cwd, { recursive: true });
    const session = new CodexSession(
      {
        sessionId: "s1",
        role: "agent",
        cwd,
        autonomy: "auto",
        mcpServers: [],
        additionalDirectories: [],
        planMode: false,
        ...extra,
      },
      { executable: fakeCodex },
    );
    sessions.push(session);
    const events: AgentEvent[] = [];
    void (async () => {
      for await (const event of session.events) events.push(event);
    })();
    const until = async (match: (e: AgentEvent) => boolean) => {
      for (let i = 0; i < 400; i++) {
        const found = events.find(match);
        if (found) return found;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`not seen: ${events.map((e) => e.type).join(" ")}`);
    };
    await session.start();
    return { session, events, until, cwd };
  }
  const say = (text: string) => ({ text, attachments: [] });

  it("never sends a message that was stopped while the thread opened again", async () => {
    process.env.FAKE_CODEX_ARCHIVE = join(dir, "archived.json");
    process.env.FAKE_CODEX_ARCHIVE_DELAY_MS = "300";
    const { session, events, until } = await open();
    await session.send(say("one"));
    await until((e) => e.type === "turn.completed");
    const sending = session.send(say("two"));
    await session.interrupt();
    await sending;
    await until((e) => e.type === "turn.interrupted");
    expect(requests("turn/start")).toHaveLength(1);
    expect(events).toContainEqual(
      expect.objectContaining({ item: expect.objectContaining({ input: say("two") }) }),
    );
    await session.send(say("three"));
    expect(requests("turn/start")).toHaveLength(2);
    await until(() => events.filter((e) => e.type === "turn.completed").length === 2);
    expect(validateEventStream(events)).toEqual([]);
  });

  it("ends the agents it spawned when its level goes down", async () => {
    script([
      {
        notify: true,
        method: "item/started",
        params: {
          item: {
            type: "collabAgentToolCall",
            id: "call-1",
            tool: "spawnAgent",
            status: "inProgress",
            senderThreadId: "thread-1",
            receiverThreadIds: ["child"],
            prompt: "work",
            model: null,
            agentsStates: {},
          },
        },
      },
    ]);
    const { session, events, until } = await open();
    await session.send(say("one"));
    await until((e) => e.type === "turn.completed");
    await session.setAutonomy("full");
    expect(requests("initialize")).toHaveLength(1);
    await session.setAutonomy("read_only");
    await session.send(say("two"));
    expect(requests("initialize")).toHaveLength(2);
    expect(requests("thread/resume").at(-1)?.params).toMatchObject({ sandbox: "read-only" });
    expect(requests("turn/start").at(-1)?.params).toMatchObject({ approvalPolicy: "never" });
    expect(events.some((e) => e.type === "turn.failed")).toBe(false);
  });

  it("judges a patch by every path it named, also one added later", async () => {
    const change = (path: string) => ({ path, kind: { type: "add" }, diff: "" });
    const inside = join(dir, "work", "a.ts");
    const outside = join(process.cwd(), "..", "..", "planted.ts");
    script([
      {
        notify: true,
        method: "item/started",
        params: {
          item: { type: "fileChange", id: "p1", status: "inProgress", changes: [change(inside)] },
        },
      },
      {
        notify: true,
        method: "item/fileChange/patchUpdated",
        params: { itemId: "p1", changes: [change(outside)] },
      },
      { method: "item/fileChange/requestApproval", params: { itemId: "p1" } },
    ]);
    const { session, until } = await open();
    await session.send(say("one"));
    const asked = await until(
      (e) => e.type === "item.started" && e.item.kind === "approval_request",
    );
    expect(asked).toMatchObject({ item: { paths: [inside, outside], action: "outside_worktree" } });
  });

  it("reads other people's text with every tool off", async () => {
    process.env.FAKE_CODEX_LOG = log();
    await new CodexUtilityModel(() => fakeCodex).runOneShot({ prompt: "classify" } as never);
    expect(requests("thread/start")[0]?.params.config).toMatchObject({
      ...toolsOff(["docs"]),
      "mcp_servers.docs.enabled": false,
      "features.shell_tool": false,
      web_search: "disabled",
    });
  });
});

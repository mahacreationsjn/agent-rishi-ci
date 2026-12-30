import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, AnsweringModels, SessionOptions } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderSession } from "../src/adapter";
import { ClaudeSession } from "../src/claude/session";
import { CodexSession } from "../src/codex/session";
import { OpenCodeAdapter } from "../src/opencode/adapter";

const wait = { timeout: 8_000, interval: 25 };
const script = (...path: string[]) => ({
  kind: "node-script" as const,
  path: process.execPath,
  script: join(import.meta.dirname, "fixtures", ...path),
});
let dir: string;
let api: Server | undefined;
const sessions: ProviderSession[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-answered-"));
});
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
  api?.close();
  api = undefined;
  for (const key of ["LOG", "STATE"]) delete process.env[`FAKE_OPENCODE_${key}`];
});
const options = (over: Partial<SessionOptions> = {}): SessionOptions => ({
  sessionId: "s1",
  role: "agent",
  cwd: dir,
  autonomy: "auto",
  mcpServers: [],
  additionalDirectories: [],
  planMode: false,
  ...over,
});

/** The names in the usage reports of a session, as they come. */
function follow(session: ProviderSession) {
  sessions.push(session);
  const usage: (AnsweringModels | undefined)[] = [];
  void (async () => {
    for await (const e of session.events as AsyncIterable<AgentEvent>)
      if (e.type === "usage.updated" && e.turnId) usage.push(e.usage.answered);
  })();
  return usage;
}

/** A turn's usage says which model answered, as far as the agent CLI lets anybody know. */
describe("which model answered a session", () => {
  it("is what Claude Code names in the session's own answers, not its subagents'", async () => {
    const answer = (model: string, parent: string | null) => ({
      type: "assistant",
      parent_tool_use_id: parent,
      message: { id: `${model}${parent}`, model, content: [{ type: "text", text: "." }] },
    });
    const messages = [
      { type: "system", subtype: "init", session_id: "c1", model: "claude-opus-5-5" },
      answer("claude-opus-5-5", null),
      answer("claude-haiku-5-5", "agent-1"),
      {
        type: "result",
        subtype: "success",
        modelUsage: { "claude-opus-5-5": { inputTokens: 3, outputTokens: 4 } },
      },
    ];
    let send = () => {};
    const sent = new Promise<void>((done) => {
      send = done;
    });
    let close = () => {};
    const closed = new Promise<void>((done) => {
      close = done;
    });
    const query = () => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          await sent;
          const value = messages.shift();
          if (value) return { done: false, value };
          await closed;
          return { done: true, value: undefined };
        },
      }),
      setPermissionMode: async () => {},
      interrupt: async () => undefined,
      supportedModels: async () => [],
      supportedCommands: async () => [],
      close: () => close(),
    });
    const session = new ClaudeSession(options(), {
      executable: { kind: "native", path: "/bin/claude" } as never,
      query: query as never,
    });
    const usage = follow(session);
    await session.send({ text: "hello", attachments: [] });
    send();
    await expect
      .poll(() => usage.at(-1), wait)
      .toEqual({
        models: ["claude-opus-5-5"],
        known: "cli",
      });
  });

  it("is what Codex names when it opens the thread, and what it switched to", async () => {
    const session = new CodexSession(options(), {
      executable: script("fake-codex", "app-server.mjs"),
    });
    await session.start();
    const usage = follow(session);
    // biome-ignore lint/suspicious/noExplicitAny: what the app-server would send
    const inside = session as any;
    const say = (method: string, params: object) =>
      inside.onNotification({
        method,
        params: { threadId: inside.mapper.codexThreadId, turnId: "turn-9", ...params },
      });
    const tokens = { totalTokens: 9, inputTokens: 5, cachedInputTokens: 0, outputTokens: 4 };
    const spent = { ...tokens, reasoningOutputTokens: 0, cacheWriteInputTokens: 0 };
    const tokenUsage = { total: spent, last: spent, modelContextWindow: 1000 };
    say("turn/started", { turn: { id: "turn-9" } });
    say("thread/tokenUsage/updated", { tokenUsage });
    await expect
      .poll(() => usage.at(-1), wait)
      .toEqual({
        models: ["gpt-configured"],
        known: "cli",
      });
    say("model/rerouted", { fromModel: "gpt-configured", toModel: "gpt-other", reason: "x" });
    say("thread/tokenUsage/updated", { tokenUsage });
    await expect.poll(() => usage.at(-1)?.models, wait).toEqual(["gpt-configured", "gpt-other"]);
  });

  describe("on OpenCode", () => {
    const log = () => join(dir, "requests.log");
    const open = async (key: string | null) => {
      process.env.FAKE_OPENCODE_LOG = log();
      process.env.FAKE_OPENCODE_STATE = join(dir, "state.json");
      const server = createServer((_req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ model: "what-answered", choices: [] }));
      });
      api = server;
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      const adapter = new OpenCodeAdapter({
        executable: script("fake-opencode", "opencode.mjs"),
        noGuardPlugin: true,
        catalog: { pollMs: 10, settlePolls: 2 },
      });
      const session = await adapter.openSession(
        options({
          model: "rishi-connection/what-was-asked",
          apiConnection: {
            connectionId: "con_1",
            provider: "sarvam-ai",
            baseUrl,
            key,
            models: ["what-was-asked"],
          },
        } as Partial<SessionOptions>),
      );
      const usage = follow(session);
      await expect
        .poll(() => existsSync(log()) && readFileSync(log(), "utf8"), wait)
        .toContain("start");
      // The address OpenCode was given: it is what asks, here in its place.
      const given = /http:\/\/127\.0\.0\.1:\d+\/[^"\\]+/.exec(readFileSync(log(), "utf8"))?.[0];
      await fetch(`${given}/chat/completions`, { method: "POST", body: "{}" });
      await session.send({ text: "hello", attachments: [] });
      await expect.poll(() => usage.length, wait).toBeGreaterThan(0);
      return usage.at(-1);
    };

    it("is what the API's answer names, whatever OpenCode was asked for", async () => {
      expect(await open("a-key-0123456789")).toEqual({
        models: ["what-answered"],
        known: "answer",
      });
    });

    it("isn't known on a connection without a key, which nothing stands in front of", async () => {
      expect(await open(null)).toBeUndefined();
    });
  });
});

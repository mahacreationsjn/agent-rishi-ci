import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, SessionOptions } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexSession } from "../src/codex/session";

const fakeCodex = {
  kind: "node-script" as const,
  path: process.execPath,
  script: join(import.meta.dirname, "fixtures", "fake-codex", "app-server.mjs"),
};

const WAIT = { timeout: 5_000 };

let dir: string;
const open: CodexSession[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-codex-resume-model-"));
  process.env.FAKE_CODEX_LOG = join(dir, "requests.log");
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
  for (const name of ["LOG", "REFUSES", "MODEL_LIST", "CONFIG_MODEL", "CONFIG_PROVIDER"]) {
    delete process.env[`FAKE_CODEX_${name}`];
  }
  rmSync(dir, { recursive: true, force: true });
});

type Logged = { method: string; params: Record<string, unknown> };

const requests = (): Logged[] => {
  const file = join(dir, "requests.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Logged);
};

async function openSession(opts: Partial<SessionOptions> = {}) {
  const session = new CodexSession(
    {
      sessionId: "s1",
      role: "agent",
      cwd: dir,
      autonomy: "auto",
      mcpServers: [],
      additionalDirectories: [],
      planMode: false,
      ...opts,
    },
    { executable: fakeCodex },
  );
  await session.start();
  open.push(session);
  const events: AgentEvent[] = [];
  void (async () => {
    for await (const e of session.events as AsyncIterable<AgentEvent>) events.push(e);
  })();
  return { session, events };
}

const ended = (events: AgentEvent[]) =>
  events.filter(
    (e) => e.type === "turn.completed" || e.type === "turn.failed" || e.type === "turn.interrupted",
  );

const notices = (events: AgentEvent[]) =>
  events.flatMap((e) => (e.type === "item.completed" && e.item.kind === "notice" ? [e.item] : []));

const calls = (method: "thread/start" | "thread/resume" | "turn/start") =>
  requests()
    .filter((r) => r.method === method)
    .map((r) => r.params);

describe("Codex resumed thread default model (repro #197)", () => {
  it("falls back to the account default model when thread/resume reports a model not in model/list", async () => {
    process.env.FAKE_CODEX_REFUSES = "gpt-configured";
    process.env.FAKE_CODEX_MODEL_LIST = "paged";
    const { session, events } = await openSession({ resumeToken: "thread-1" });
    await session.send({ text: "Hello", attachments: [] });
    await vi.waitFor(() => expect(ended(events)).toHaveLength(1), WAIT);

    expect(calls("thread/resume").map((p) => p.model)).toEqual([undefined]);
    expect(calls("thread/start")).toEqual([]);
    expect(ended(events).map((e) => e.type)).toEqual(["turn.completed"]);
    expect(calls("turn/start").map((p) => p.model)).toEqual(["gpt-sol"]);
    expect(events.find((e) => e.type === "session.updated")).toMatchObject({
      type: "session.updated",
      model: "gpt-sol",
    });
    expect(notices(events)).toEqual([
      expect.objectContaining({
        level: "warning",
        code: "model_replaced",
        message: expect.stringContaining("gpt-configured"),
      }),
    ]);
    expect(notices(events)[0]?.message).toContain("gpt-sol");
  });
});

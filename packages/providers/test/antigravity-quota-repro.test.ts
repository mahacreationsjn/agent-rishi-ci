import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, SessionOptions } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderSession } from "../src/adapter";
import { AntigravityAdapter } from "../src/antigravity/adapter";

const fakeAgy = {
  kind: "node-script" as const,
  path: process.execPath,
  script: join(import.meta.dirname, "fixtures", "fake-agy", "agy.mjs"),
};

let dir: string;
let home: string;
const sessions: ProviderSession[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-agy-quota-"));
  home = mkdtempSync(join(tmpdir(), "agent-rishi-agy-quota-home-"));
});

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
});

async function runTurn(script: Record<string, unknown>[]): Promise<AgentEvent[]> {
  const file = join(dir, "script.json");
  writeFileSync(file, JSON.stringify(script));
  const adapter = new AntigravityAdapter({ executable: fakeAgy, home });
  const opts: SessionOptions = {
    sessionId: "s1",
    role: "agent",
    cwd: dir,
    autonomy: "auto",
    mcpServers: [],
    additionalDirectories: [],
    planMode: false,
    env: { FAKE_AGY_SCRIPT: file },
  };
  const session = await adapter.openSession(opts);
  sessions.push(session);

  const it = session.events[Symbol.asyncIterator]();
  const events: AgentEvent[] = [];
  await session.send({ text: "Continue the task", attachments: [] });
  for (;;) {
    const next = await it.next();
    if (next.done) throw new Error("event stream ended");
    events.push(next.value);
    if (
      (next.value.type === "turn.completed" ||
        next.value.type === "turn.failed" ||
        next.value.type === "turn.interrupted") &&
      next.value.threadId === "s1:thread-root"
    ) {
      return events;
    }
  }
}

describe("Antigravity CLI quota notice reproduction (#172)", () => {
  it("fails the turn with usage_limit when agy ends with the quota notice", async () => {
    const notice =
      "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h36m58s.";
    const events = await runTurn([
      { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: notice } } },
      { stopReason: "end_turn" },
    ]);
    const end = events.at(-1);
    expect(end).toMatchObject({
      type: "turn.failed",
      error: { kind: "usage_limit" },
    });
  });
});

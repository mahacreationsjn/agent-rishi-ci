import type { AgentEvent } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { OpenCodeEventMapper } from "../src/opencode/mapper";
import type { OcEvent, OcTokens } from "../src/opencode/protocol";

const ROOT = "ses_1";
const CHILD = "ses_2";
const tokens = (input: number, output = 5): OcTokens => ({
  input,
  output,
  reasoning: 2,
  cache: { read: 20, write: 0 },
});
const sum = (...all: OcTokens[]): OcTokens => ({
  input: all.reduce((n, t) => n + (t.input ?? 0), 0),
  output: all.reduce((n, t) => n + (t.output ?? 0), 0),
  reasoning: 2 * all.length,
  cache: { read: 20 * all.length, write: 0 },
});

/** A session as OpenCode 2.4 reports it; `used`: what its own total says when it is opened. */
function session(used?: { tokens?: OcTokens; cost?: number }) {
  const events: AgentEvent[] = [];
  const m = new OpenCodeEventMapper({
    sessionId: "s1",
    emit: (e) => events.push(e),
    tools: { cwd: "/repo", mcpServers: [] },
  });
  m.adopt(ROOT, used);
  const feed = (type: string, data: object, id = ROOT) =>
    m.handle({ type, data: { sessionID: id, ...data } } as unknown as OcEvent);
  return {
    m,
    step: (t: OcTokens, cost = 0, id = ROOT) =>
      feed("session.step.ended", { assistantMessageID: "m", tokens: t, cost }, id),
    total: (t: OcTokens, cost = 0, id = ROOT) =>
      feed("session.usage.updated", { tokens: t, cost }, id),
    compacted: (t: OcTokens, cost = 0) =>
      feed("session.compaction.ended", { reason: "auto", tokens: t, cost }),
    child: () => feed("session.created", { parentID: ROOT }, CHILD),
    /** The latest usage of each turn, as the ledger keeps it. */
    usage: () =>
      Object.fromEntries(
        events.flatMap((e) => (e.type === "usage.updated" ? [[e.turnId ?? "", e.usage]] : [])),
      ),
  };
}
const NEW = {
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  cost: 0,
};

describe("the calls OpenCode makes beside a session's answers", () => {
  it("are counted from its own total: the one that names a conversation", () => {
    const s = session(NEW);
    s.m.beginTurn("a");
    s.total(tokens(81));
    s.step(tokens(82));
    s.total(sum(tokens(81), tokens(82)));
    expect(s.usage().a).toMatchObject({
      inputTokens: 163,
      outputTokens: 14,
      reasoningTokens: 4,
      cachedInputTokens: 40,
      // The size of the conversation is the answer's alone.
      contextTokens: 82 + 5 + 2 + 20,
    });
  });

  it("are counted once when a total only repeats what the steps said", () => {
    const s = session(NEW);
    s.m.beginTurn("a");
    s.step(tokens(100), 0.002);
    s.total(tokens(100), 0.002);
    s.step(tokens(200), 0.004);
    s.total(sum(tokens(100), tokens(200)), 0.006);
    expect(s.usage().a).toMatchObject({ inputTokens: 300, outputTokens: 14, costUsd: 0.006 });
  });

  it("are counted once for a compaction, however many calls it took", () => {
    const s = session(NEW);
    s.m.beginTurn("a");
    s.step(tokens(100));
    s.total(tokens(100));
    s.total(sum(tokens(100), tokens(110)));
    s.total(sum(tokens(100), tokens(110), tokens(111)));
    expect(s.usage().a?.contextTokens).toBe(100 + 5 + 2 + 20);
    s.compacted(sum(tokens(110), tokens(111)));
    expect(s.usage().a?.inputTokens).toBe(321);
  });

  it("count in the turn that ended when they come after it", () => {
    const s = session(NEW);
    s.m.beginTurn("a");
    s.step(tokens(82));
    s.total(tokens(82));
    s.m.endTurn({ type: "completed" });
    s.total(sum(tokens(82), tokens(81)));
    expect(s.usage().a?.inputTokens).toBe(163);
  });

  it("carry their cost, so the turn's isn't short of them", () => {
    const s = session(NEW);
    s.m.beginTurn("a");
    s.total(tokens(81), 0.001);
    s.step(tokens(82), 0.002);
    s.total(sum(tokens(81), tokens(82)), 0.003);
    expect(s.usage().a?.costUsd).toBeCloseTo(0.003, 8);
  });

  it("leave a resumed session's earlier use where it was counted", () => {
    const s = session({ tokens: tokens(5_000), cost: 0 });
    s.m.beginTurn("b");
    s.step(tokens(100));
    s.total(sum(tokens(5_000), tokens(100)));
    expect(s.usage().b?.inputTokens).toBe(100);
  });

  it("aren't guessed where a session's earlier use isn't known", () => {
    const s = session();
    s.m.beginTurn("b");
    s.step(tokens(100));
    s.total(tokens(9_000));
    expect(s.usage().b?.inputTokens).toBe(100);
    s.total(sum(tokens(9_000), tokens(50)));
    expect(s.usage().b?.inputTokens).toBe(150);
  });

  it("are counted for a subagent by its own session's total", () => {
    const s = session(NEW);
    s.m.beginTurn("a");
    const data = { assistantMessageID: "m", id: "call-1" };
    const root = { sessionID: ROOT, ...data };
    s.m.handle({ type: "session.tool.input.started", data: { ...root, name: "subagent" } });
    s.m.handle({
      type: "session.tool.called",
      data: { ...root, input: { agent: "general", description: "d", prompt: "p" } },
    });
    s.child();
    s.total(tokens(40), 0, CHILD);
    s.step(tokens(300), 0, CHILD);
    s.total(sum(tokens(300), tokens(40)), 0, CHILD);
    expect(s.usage().a?.inputTokens).toBe(340);
  });

  it("are what the steps say for an OpenCode that gives no totals", () => {
    const s = session();
    s.m.beginTurn("a");
    s.step(tokens(100));
    s.compacted(tokens(110));
    expect(s.usage().a?.inputTokens).toBe(210);
  });
});

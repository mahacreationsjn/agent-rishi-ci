import type { AgentEvent } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { OpenCodeEventMapper } from "../src/opencode/mapper";
import type { OcEvent } from "../src/opencode/protocol";
import { validateEventStream } from "../src/replay/validate";

const ROOT = "ses_root";
const CHILD = "ses_child";
const CALL = "call-1";
const tokens = { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 0 } };

/** A root turn that starts a subagent OpenCode runs in the background (2.4's default). */
function launched() {
  const events: AgentEvent[] = [];
  const m = new OpenCodeEventMapper({
    sessionId: "s1",
    emit: (e) => events.push(e),
    tools: { cwd: "/repo", mcpServers: [] },
  });
  m.rootSession = ROOT;
  events.push({ type: "thread.started", thread: { id: m.rootThreadId } });
  const feed = (...list: OcEvent[]) => {
    for (const event of list) m.handle(event);
  };
  m.beginTurn("turn-a");
  feed(
    { type: "session.execution.started", data: { sessionID: ROOT } },
    toolInput(CALL, "subagent", ROOT),
    called(CALL, { agent: "explore", description: "Review", prompt: "Review it" }),
    { type: "session.created", data: { sessionID: CHILD, parentID: ROOT } } as OcEvent,
    inBackground(CALL),
    step(ROOT, "msg-root"),
  );
  return { m, events, feed };
}

const called = (id: string, input: Record<string, unknown>): OcEvent =>
  ({
    type: "session.tool.called",
    data: { sessionID: ROOT, assistantMessageID: "msg-root", id, input },
  }) as unknown as OcEvent;
const toolInput = (id: string, name: string, sessionID: string): OcEvent =>
  ({
    type: "session.tool.input.started",
    data: { sessionID, assistantMessageID: "msg", id, name },
  }) as unknown as OcEvent;
const inBackground = (id: string): OcEvent =>
  ({
    type: "session.tool.success",
    data: {
      sessionID: ROOT,
      assistantMessageID: "msg-root",
      id,
      content: [{ type: "text", text: `The subagent is working in the background (${CHILD}).` }],
      metadata: { sessionID: CHILD, status: "running", truncated: false },
    },
  }) as unknown as OcEvent;
const step = (sessionID: string, msg: string): OcEvent =>
  ({
    type: "session.step.ended",
    data: { sessionID, assistantMessageID: msg, finish: "stop", cost: 0.001, tokens },
  }) as unknown as OcEvent;
const ended = (sessionID: string): OcEvent => ({
  type: "session.execution.succeeded",
  data: { sessionID },
});
const says = (sessionID: string, msg: string, text: string): OcEvent[] => {
  const data = { sessionID, assistantMessageID: msg, ordinal: 0 };
  return [
    { type: "session.text.started", data },
    { type: "session.text.ended", data: { ...data, text } },
  ];
};

const cards = (events: AgentEvent[]) =>
  events.flatMap((e) =>
    e.type === "item.completed" && e.item.kind === "subagent" ? [e.item] : [],
  );
const usage = (events: AgentEvent[]) =>
  events.flatMap((e) => (e.type === "usage.updated" ? [{ turnId: e.turnId, ...e.usage }] : []));

describe("OpenCode subagents in the background", () => {
  it("stay open after the turn that started them, until their own work ends", () => {
    const { events, feed } = launched();
    expect(cards(events)).toEqual([]);
    feed(ended(ROOT));
    expect(cards(events)).toEqual([]);

    feed(...says(CHILD, "msg-child", "No bugs found."));
    const said = events.find(
      (e) => e.type === "item.completed" && e.item.kind === "assistant_message",
    );
    expect(said).toMatchObject({ threadId: `s1:thread-${CALL}`, item: { text: "No bugs found." } });

    feed(ended(CHILD));
    expect(cards(events)).toMatchObject([{ status: "completed", summary: "No bugs found." }]);
    expect(validateEventStream(events)).toEqual([]);
  });

  it("count what they use after the turn in the turn that started them", () => {
    const { events, feed, m } = launched();
    feed(ended(ROOT));
    feed(step(CHILD, "msg-child"));
    expect(usage(events).at(-1)).toMatchObject({
      turnId: "turn-a",
      inputTokens: 200,
      costUsd: 0.002,
    });
    // An older turn's report must not replace the session's current context size.
    expect(usage(events).at(-1)?.contextTokens).toBeUndefined();

    m.beginTurn("turn-b");
    feed(step(CHILD, "msg-child-2"), step(ROOT, "msg-root-2"));
    expect(usage(events).slice(-2)).toMatchObject([
      { turnId: "turn-a", inputTokens: 300 },
      { turnId: "turn-b", inputTokens: 100, contextTokens: 135 },
    ]);
  });

  it("keep a place to ask and their tool calls while no turn runs", () => {
    const { feed, m } = launched();
    feed(toolInput("call-shell", "shell", CHILD), ended(ROOT));
    expect(m.ctxFor(CHILD)).toEqual({ threadId: `s1:thread-${CALL}`, turnId: `${CALL}-turn` });
    expect(m.tool("call-shell", CHILD)?.name).toBe("shell");
    // The same id in another session is another call.
    expect(m.tool("call-shell", ROOT)).toBeUndefined();
    expect(m.backgroundSessions).toEqual([CHILD]);
    feed(ended(CHILD));
    expect(m.ctxFor(CHILD)).toBeUndefined();
    expect(m.backgroundSessions).toEqual([]);
  });

  it("end at once when their work was over before OpenCode answered the call", () => {
    const events: AgentEvent[] = [];
    const m = new OpenCodeEventMapper({
      sessionId: "s1",
      emit: (e) => events.push(e),
      tools: { cwd: "/repo", mcpServers: [] },
    });
    m.rootSession = ROOT;
    m.beginTurn("turn-a");
    m.handle(toolInput(CALL, "subagent", ROOT));
    m.handle(called(CALL, { agent: "explore", prompt: "Look" }));
    m.handle({ type: "session.created", data: { sessionID: CHILD, parentID: ROOT } } as OcEvent);
    for (const e of says(CHILD, "msg-child", "Done.")) m.handle(e);
    m.handle(ended(CHILD));
    m.handle(inBackground(CALL));
    expect(cards(events)).toMatchObject([{ status: "completed", summary: "Done." }]);
  });

  it("hand over to a later call that continues the same subagent", () => {
    const { events, feed, m } = launched();
    feed(...says(CHILD, "msg-child", "Half way."), ended(ROOT));
    m.beginTurn("turn-b");
    feed(toolInput("call-2", "subagent", ROOT));
    feed(called("call-2", { agent: "explore", prompt: "Also check tests", sessionID: CHILD }));
    feed(inBackground("call-2"), ended(ROOT));
    expect(cards(events)).toMatchObject([{ id: CALL, status: "completed", summary: "Half way." }]);
    feed(...says(CHILD, "msg-child-2", "All checked."), ended(CHILD));
    expect(cards(events)[1]).toMatchObject({ id: "call-2", summary: "All checked." });
  });

  it("are interrupted when OpenCode itself stops", () => {
    const { events, feed, m } = launched();
    feed(ended(ROOT));
    m.stop({ type: "interrupted" });
    expect(cards(events)).toMatchObject([{ status: "cancelled" }]);
    expect(validateEventStream(events)).toEqual([]);
  });

  it("count and can be stopped when their session works again after its run was over", () => {
    const { m, events, feed } = launched();
    feed(ended(ROOT), ended(CHILD));
    expect(m.backgroundSessions).toEqual([]);
    const turns = () => events.filter((e) => e.type === "turn.started").length;
    const before = turns();
    feed({ type: "session.execution.started", data: { sessionID: CHILD } });
    expect(turns()).toBe(before + 1);
    expect(m.backgroundSessions).toEqual([CHILD]);
    expect(m.ctxFor(CHILD)?.turnId).toBe(`${CALL}-turn-2`);
    feed(step(CHILD, "msg-child-3"));
    expect(events.at(-1)).toMatchObject({ type: "usage.updated", turnId: "turn-a" });
    feed(ended(CHILD));
    expect(m.backgroundSessions).toEqual([]);
    expect(validateEventStream(events)).toEqual([]);
  });

  it("stay their call's when a later call that names their session fails", () => {
    const { m, events, feed } = launched();
    feed(
      toolInput("call-2", "subagent", ROOT),
      called("call-2", { agent: "nope", sessionID: CHILD }),
    );
    feed({
      type: "session.tool.failed",
      data: {
        sessionID: ROOT,
        assistantMessageID: "msg-root",
        id: "call-2",
        error: { type: "unknown", message: "Unknown agent" },
      },
    } as unknown as OcEvent);
    feed(ended(ROOT));
    expect(m.backgroundSessions).toEqual([CHILD]);
    feed(step(CHILD, "msg-child-4"));
    expect(events.at(-1)).toMatchObject({ type: "usage.updated", turnId: "turn-a" });
    feed(ended(CHILD));
    expect(validateEventStream(events)).toEqual([]);
  });
});

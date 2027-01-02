import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, SessionOptions } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProviderSession } from "../src/adapter";
import { AntigravityAdapter } from "../src/antigravity/adapter";
import { parseAgyUsage } from "../src/antigravity/plan-usage";
import { agyQuotaOutcome, parseAgyResetDurationMs } from "../src/antigravity/quota";

const fakeAgy = {
  kind: "node-script" as const,
  path: process.execPath,
  script: join(import.meta.dirname, "fixtures", "fake-agy", "agy.mjs"),
};

const NOTICE_BASE =
  "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
const NOTICE_HMS = `${NOTICE_BASE} Resets in 1h36m58s.`;
const NOTICE_MIN = `${NOTICE_BASE} Resets in 45m.`;

const chunk = (text: string) => ({
  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
});

const USAGE_SAMPLE = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response:
    "Gemini Models\tWeekly Limit Remaining\t39%\t2027-01-03T07:00:02Z\nGemini Models\tFive Hour Limit Remaining\t52%\t2026-12-31T18:43:07Z\n",
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              window: "weekly",
              remaining_fraction: 0.3886906,
              reset_time: "2027-01-03T07:00:02Z",
            },
            {
              id: "gemini-5h",
              window: "5h",
              remaining_fraction: 0.5202428,
              reset_time: "2026-12-31T18:43:07Z",
            },
          ],
        },
      ],
    },
  },
});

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

async function runTurn(
  script: Record<string, unknown>[],
  env: Record<string, string> = {},
): Promise<{ events: AgentEvent[]; session: ProviderSession }> {
  const file = join(dir, `script-${Math.random().toString(36).slice(2)}.json`);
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
    env: { FAKE_AGY_SCRIPT: file, ...env },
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
      return { events, session };
    }
  }
}

describe("parseAgyResetDurationMs and agyQuotaOutcome", () => {
  const NOW = Date.parse("2026-12-31T10:00:00.000Z");

  it("parses hours, minutes and seconds in any combination", () => {
    expect(parseAgyResetDurationMs("1h36m58s")).toBe((3600 + 36 * 60 + 58) * 1000);
    expect(parseAgyResetDurationMs("45m")).toBe(45 * 60 * 1000);
    expect(parseAgyResetDurationMs("2h")).toBe(2 * 3600 * 1000);
    expect(parseAgyResetDurationMs("30s")).toBe(30 * 1000);
    expect(parseAgyResetDurationMs("1h 5m 10s")).toBe((3600 + 5 * 60 + 10) * 1000);
    expect(parseAgyResetDurationMs("0s")).toBeUndefined();
    expect(parseAgyResetDurationMs(undefined)).toBeUndefined();
    expect(parseAgyResetDurationMs("soon")).toBeUndefined();
  });

  it("computes retryAt from the reset countdown and omits it when missing", () => {
    expect(agyQuotaOutcome({ text: NOTICE_HMS, lastChunk: NOTICE_HMS }, NOW)).toEqual({
      type: "failed",
      code: "usage_limit",
      kind: "usage_limit",
      retryable: true,
      message: NOTICE_HMS,
      retryAt: "2026-12-31T11:36:58.000Z",
    });
    expect(agyQuotaOutcome({ text: NOTICE_MIN, lastChunk: NOTICE_MIN }, NOW)).toEqual({
      type: "failed",
      code: "usage_limit",
      kind: "usage_limit",
      retryable: true,
      message: NOTICE_MIN,
      retryAt: "2026-12-31T10:45:00.000Z",
    });
    expect(agyQuotaOutcome({ text: NOTICE_BASE, lastChunk: NOTICE_BASE }, NOW)).toEqual({
      type: "failed",
      code: "usage_limit",
      kind: "usage_limit",
      retryable: true,
      message: NOTICE_BASE,
    });
  });

  it("accepts the notice after a newline following partial output, but rejects quotes and fences", () => {
    expect(
      agyQuotaOutcome(
        { text: `I edited src/app.ts.\n\n${NOTICE_MIN}`, lastChunk: `\n\n${NOTICE_MIN}` },
        NOW,
      ),
    ).toMatchObject({ type: "failed", kind: "usage_limit" });

    // Inside a fenced code block.
    expect(
      agyQuotaOutcome({ text: `Here it is:\n\`\`\`\n${NOTICE_HMS}`, lastChunk: NOTICE_HMS }, NOW),
    ).toBeUndefined();
    // After an intro colon.
    expect(
      agyQuotaOutcome({ text: `The CLI prints:\n${NOTICE_HMS}`, lastChunk: NOTICE_HMS }, NOW),
    ).toBeUndefined();
    // Mid-line prose before the chunk.
    expect(
      agyQuotaOutcome({ text: `The CLI says ${NOTICE_HMS}`, lastChunk: NOTICE_HMS }, NOW),
    ).toBeUndefined();
    // Markdown blockquote.
    expect(
      agyQuotaOutcome({ text: `> ${NOTICE_HMS}`, lastChunk: `> ${NOTICE_HMS}` }, NOW),
    ).toBeUndefined();
  });

  it("detects the notice when it is split across chunks and still rejects quotes and fences", () => {
    const first = "⚠ Individual quota reached. ";
    const tail = "Please upgrade your subscription to increase your limits. Resets in 1h36m58s.";
    expect(agyQuotaOutcome({ text: `${first}${tail}`, lastChunk: tail }, NOW)).toEqual({
      type: "failed",
      code: "usage_limit",
      kind: "usage_limit",
      retryable: true,
      message: NOTICE_HMS,
      retryAt: "2026-12-31T11:36:58.000Z",
    });

    // Trailing newline after a split notice.
    expect(agyQuotaOutcome({ text: `${first}${tail}\n`, lastChunk: "\n" }, NOW)).toMatchObject({
      type: "failed",
      kind: "usage_limit",
      message: NOTICE_HMS,
    });

    // After partial output on a preceding paragraph.
    expect(
      agyQuotaOutcome({ text: `I edited src/app.ts.\n\n${first}${tail}`, lastChunk: tail }, NOW),
    ).toMatchObject({
      type: "failed",
      kind: "usage_limit",
      message: NOTICE_HMS,
      retryAt: "2026-12-31T11:36:58.000Z",
    });

    // Split inside a fenced code block.
    expect(
      agyQuotaOutcome({ text: `Here it is:\n\`\`\`\n${first}${tail}`, lastChunk: tail }, NOW),
    ).toBeUndefined();
    // Split after an intro colon.
    expect(
      agyQuotaOutcome({ text: `The CLI prints:\n${first}${tail}`, lastChunk: tail }, NOW),
    ).toBeUndefined();
    // Split mid-line after prose.
    expect(
      agyQuotaOutcome({ text: `The CLI says ${first}${tail}`, lastChunk: tail }, NOW),
    ).toBeUndefined();
    // Split in a Markdown blockquote.
    expect(agyQuotaOutcome({ text: `> ${first}${tail}`, lastChunk: tail }, NOW)).toBeUndefined();
  });
});

describe("Antigravity CLI quota notice over ACP", () => {
  it("fails with usage_limit and retryAt for hours, minutes and seconds", async () => {
    const before = Date.now();
    const { events } = await runTurn([chunk(NOTICE_HMS), { stopReason: "end_turn" }]);
    const after = Date.now();
    const end = events.at(-1);
    expect(end).toMatchObject({
      type: "turn.failed",
      error: { code: "usage_limit", kind: "usage_limit", retryable: true, message: NOTICE_HMS },
    });
    if (end?.type !== "turn.failed") throw new Error("expected turn.failed");
    const retryMs = Date.parse(end.error.retryAt ?? "");
    const expected = (3600 + 36 * 60 + 58) * 1000;
    expect(retryMs).toBeGreaterThanOrEqual(before + expected - 1000);
    expect(retryMs).toBeLessThanOrEqual(after + expected + 1000);
  });

  it("fails with usage_limit and retryAt for minutes only", async () => {
    const before = Date.now();
    const { events } = await runTurn([chunk(NOTICE_MIN), { stopReason: "end_turn" }]);
    const end = events.at(-1);
    expect(end).toMatchObject({ type: "turn.failed", error: { kind: "usage_limit" } });
    if (end?.type !== "turn.failed") throw new Error("expected turn.failed");
    const retryMs = Date.parse(end.error.retryAt ?? "");
    expect(retryMs).toBeGreaterThanOrEqual(before + 45 * 60_000 - 1000);
  });

  it("fails with usage_limit and no retryAt when the notice omits a reset time", async () => {
    const { events } = await runTurn([chunk(NOTICE_BASE), { stopReason: "end_turn" }]);
    const end = events.at(-1);
    expect(end).toMatchObject({
      type: "turn.failed",
      error: { code: "usage_limit", kind: "usage_limit", retryable: true, message: NOTICE_BASE },
    });
    if (end?.type !== "turn.failed") throw new Error("expected turn.failed");
    expect(end.error.retryAt).toBeUndefined();
  });

  it("detects the notice after half an answer", async () => {
    const { events } = await runTurn([
      chunk("I updated the parser and checked the edge cases."),
      chunk(`\n\n${NOTICE_HMS}`),
      { stopReason: "end_turn" },
    ]);
    expect(events.at(-1)).toMatchObject({ type: "turn.failed", error: { kind: "usage_limit" } });
  });

  it("detects the notice when streamed across multiple chunks", async () => {
    const before = Date.now();
    const { events } = await runTurn([
      chunk("Individual quota reached. "),
      chunk("Please upgrade your subscription to increase your limits. Resets in 1h36m58s."),
      { stopReason: "end_turn" },
    ]);
    const after = Date.now();
    const end = events.at(-1);
    expect(end).toMatchObject({
      type: "turn.failed",
      error: {
        code: "usage_limit",
        kind: "usage_limit",
        retryable: true,
        message:
          "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h36m58s.",
      },
    });
    if (end?.type !== "turn.failed") throw new Error("expected turn.failed");
    const retryMs = Date.parse(end.error.retryAt ?? "");
    const expected = (3600 + 36 * 60 + 58) * 1000;
    expect(retryMs).toBeGreaterThanOrEqual(before + expected - 1000);
    expect(retryMs).toBeLessThanOrEqual(after + expected + 1000);
  });

  it("detects the notice after tool calls", async () => {
    const { events } = await runTurn([
      chunk("Checking files."),
      {
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "t1",
          name: "read_file",
          kind: "read",
          title: "Read file",
          status: "in_progress",
        },
      },
      {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          status: "completed",
        },
      },
      chunk(NOTICE_HMS),
      { stopReason: "end_turn" },
    ]);
    expect(events.at(-1)).toMatchObject({ type: "turn.failed", error: { kind: "usage_limit" } });
  });

  it("does not trigger when the agent quotes the notice in prose, code or a file", async () => {
    const head = "⚠ Individual quota reached. ";
    const tail = "Please upgrade your subscription to increase your limits. Resets in 1h36m58s.";
    const quoted = [
      [chunk(`When out of quota, agy prints:\n> ${NOTICE_HMS}`)],
      [chunk(`The error message is \`${NOTICE_HMS}\`.`)],
      [chunk("```\n"), chunk(NOTICE_HMS), chunk("\n```")],
      [chunk("```\n"), chunk(head), chunk(tail), chunk("\n```")],
      [chunk("```\n"), chunk(head), chunk(tail)],
      [chunk("I saw:\n"), chunk(NOTICE_HMS)],
      [chunk("The CLI prints:\n"), chunk(head), chunk(tail)],
      [chunk("The CLI says "), chunk(head), chunk(tail)],
      [chunk("> "), chunk(head), chunk(tail)],
      [chunk(NOTICE_HMS), chunk("\nThat is the notice the CLI emits.")],
      [
        {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "w1",
            name: "write_file",
            kind: "edit",
            title: "Write fixture",
            status: "completed",
            rawInput: { Path: join(dir, "notice.txt"), Content: NOTICE_HMS },
          },
        },
        chunk("Wrote the fixture."),
      ],
      [
        chunk(NOTICE_HMS),
        {
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "r1",
            name: "read_file",
            kind: "read",
            title: "Read",
            status: "completed",
          },
        },
      ],
    ];
    for (const script of quoted) {
      const { events } = await runTurn([...script, { stopReason: "end_turn" }]);
      expect(events.at(-1)?.type).toBe("turn.completed");
    }
  });
});

describe("Antigravity CLI plan usage (agy usage --json)", () => {
  it("parses weekly and 5-hour buckets into Agent Rishi rate limit windows", () => {
    expect(parseAgyUsage(USAGE_SAMPLE)).toEqual({
      rateLimits: [
        {
          id: "weekly-gemini",
          status: "ok",
          usedPercent: 61.1,
          resetsAt: "2027-01-03T07:00:02.000Z",
        },
        {
          id: "5h-gemini",
          status: "ok",
          usedPercent: 48,
          resetsAt: "2026-12-31T18:43:07.000Z",
        },
      ],
    });
    expect(parseAgyUsage("not json")).toBeUndefined();
    expect(parseAgyUsage(JSON.stringify({ status: "ERROR" }))).toBeUndefined();
  });

  it("marks a depleted bucket as limited", () => {
    const empty = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0,
                  reset_time: "2026-12-31T18:43:07Z",
                },
              ],
            },
          ],
        },
      },
    });
    expect(parseAgyUsage(empty)).toEqual({
      rateLimits: [
        {
          id: "5h-gemini",
          status: "limited",
          usedPercent: 100,
          resetsAt: "2026-12-31T18:43:07.000Z",
        },
      ],
    });
  });

  it("emits usage.updated rateLimits after a turn from agy usage --json", async () => {
    const { session } = await runTurn([chunk("Done.")], { FAKE_AGY_USAGE: USAGE_SAMPLE });
    const it = session.events[Symbol.asyncIterator]();
    const next = await Promise.race([
      it.next(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("timed out waiting for usage.updated")), 5000),
      ),
    ]);
    expect(next.done).toBe(false);
    expect(next.value).toMatchObject({
      type: "usage.updated",
      threadId: "s1:thread-root",
      usage: {
        rateLimits: [
          { id: "weekly-gemini", usedPercent: 61.1 },
          { id: "5h-gemini", usedPercent: 48 },
        ],
      },
    });
  });
});

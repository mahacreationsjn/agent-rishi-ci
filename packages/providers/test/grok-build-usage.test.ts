import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, SessionOptions } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { AcpPromptChain } from "../src/acp/steering";
import { CursorAdapter } from "../src/cursor/adapter";
import { grokPromptUsage } from "../src/cursor/grok";
import { clearExecutableCache } from "../src/util/locate";

const fakeGrokScript = join(import.meta.dirname, "fixtures", "fake-grok", "agent.mjs");
const fakeGrok = { kind: "node-script" as const, path: process.execPath, script: fakeGrokScript };
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function baseSessionOpts(cwd: string, extra: Partial<SessionOptions> = {}): SessionOptions {
  return SessionOptions.parse({
    sessionId: "s-grok-usage",
    role: "agent",
    cwd,
    autonomy: "full",
    mcpServers: [],
    additionalDirectories: [],
    planMode: false,
    ...extra,
  });
}

async function runTurn(
  script: unknown[],
  extraOpts: Partial<SessionOptions> = {},
): Promise<{
  end: AgentEvent | undefined;
  usageEvents: Extract<AgentEvent, { type: "usage.updated" }>[];
}> {
  const root = makeTempDir("ar-grok-usage-");
  const scriptFile = join(root, "script.json");
  writeFileSync(scriptFile, JSON.stringify(script));

  const adapter = new CursorAdapter({ executable: fakeGrok, startTimeoutMs: 10_000 });
  const session = await adapter.openSession(
    baseSessionOpts(root, {
      ...extraOpts,
      env: { ...extraOpts.env, FAKE_GROK_SCRIPT: scriptFile },
    }),
  );
  try {
    const events: AgentEvent[] = [];
    const done = (async () => {
      for await (const event of session.events) {
        events.push(event);
        if (
          event.type === "turn.completed" ||
          event.type === "turn.failed" ||
          event.type === "turn.interrupted"
        ) {
          return event;
        }
      }
      return undefined;
    })();

    await session.send({ text: "Hi", attachments: [] });
    const end = await done;
    const usageEvents = events.filter(
      (e): e is Extract<AgentEvent, { type: "usage.updated" }> => e.type === "usage.updated",
    );
    return { end, usageEvents };
  } finally {
    await session.close();
  }
}

afterEach(() => {
  clearExecutableCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Grok Build token usage (#213)", () => {
  it("records token usage reported under _meta.usage in session/prompt result", async () => {
    const { end, usageEvents } = await runTurn([
      [
        {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Hello." },
          },
        },
        {
          stopReason: "end_turn",
          _meta: {
            modelId: "grok-4.7",
            totalTokens: 30504,
            inputTokens: 30395,
            outputTokens: 109,
            cachedReadTokens: 2560,
            reasoningTokens: 108,
            usage: {
              inputTokens: 30395,
              outputTokens: 109,
              totalTokens: 30504,
              cachedReadTokens: 2560,
              cacheCreationTokens: 0,
              reasoningTokens: 108,
              modelCalls: 1,
              numTurns: 1,
              modelUsage: {
                "grok-4.7": {
                  inputTokens: 30395,
                  outputTokens: 109,
                  totalTokens: 30504,
                  cachedReadTokens: 2560,
                  cacheCreationTokens: 0,
                  reasoningTokens: 108,
                  modelCalls: 1,
                  apiDurationMs: 0,
                },
              },
            },
          },
        },
      ],
    ]);

    expect(end).toMatchObject({ type: "turn.completed", stopReason: "end_turn" });
    expect(usageEvents.at(-1)?.usage).toEqual({
      inputTokens: 27835,
      outputTokens: 109,
      cachedInputTokens: 2560,
      cacheWriteTokens: 0,
      reasoningTokens: 108,
    });
  });

  it("maps cacheCreationTokens to cacheWriteTokens and subtracts it from fresh input", async () => {
    const { end, usageEvents } = await runTurn([
      [
        {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Cached write." },
          },
        },
        {
          stopReason: "end_turn",
          _meta: {
            modelId: "grok-4.7",
            usage: {
              inputTokens: 10000,
              outputTokens: 250,
              totalTokens: 10250,
              cachedReadTokens: 2000,
              cacheCreationTokens: 1500,
              reasoningTokens: 40,
            },
          },
        },
      ],
    ]);

    expect(end).toMatchObject({ type: "turn.completed", stopReason: "end_turn" });
    expect(usageEvents.at(-1)?.usage).toEqual({
      inputTokens: 6500,
      outputTokens: 250,
      cachedInputTokens: 2000,
      cacheWriteTokens: 1500,
      reasoningTokens: 40,
    });
  });

  it("keeps standard usage and ignores _meta.usage when both are present", async () => {
    const { end, usageEvents } = await runTurn([
      [
        {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Both." },
          },
        },
        {
          stopReason: "end_turn",
          usage: {
            inputTokens: 500,
            outputTokens: 25,
            cachedReadTokens: 100,
            cachedWriteTokens: 50,
            thoughtTokens: 10,
          },
          _meta: {
            modelId: "grok-4.7",
            usage: {
              inputTokens: 30395,
              outputTokens: 109,
              cachedReadTokens: 2560,
              cacheCreationTokens: 500,
              reasoningTokens: 108,
            },
          },
        },
      ],
    ]);

    expect(end).toMatchObject({ type: "turn.completed", stopReason: "end_turn" });
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]?.usage).toEqual({
      inputTokens: 350,
      outputTokens: 25,
      cachedInputTokens: 100,
      cacheWriteTokens: 50,
      reasoningTokens: 10,
    });
  });

  it("adds up usage from both prompts after a refusal follow-up", async () => {
    const { end, usageEvents } = await runTurn(
      [
        [
          {
            request: "session/request_permission",
            params: {
              toolCall: {
                toolCallId: "e1",
                kind: "edit",
                title: "Edit outside",
                locations: [{ path: join(tmpdir(), "outside-file.txt") }],
              },
              options: [
                { optionId: "allow-always", kind: "allow_always" },
                { optionId: "allow-once", kind: "allow_once" },
                { optionId: "reject-once", kind: "reject_once" },
              ],
            },
          },
          {
            stopReason: "cancelled",
            _meta: {
              cancellationCategory: "PermissionRejected",
              usage: {
                inputTokens: 1000,
                outputTokens: 20,
                cachedReadTokens: 200,
                cacheCreationTokens: 50,
                reasoningTokens: 10,
              },
            },
          },
        ],
        [
          {
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Carried on without it." },
            },
          },
          {
            stopReason: "end_turn",
            _meta: {
              usage: {
                inputTokens: 2000,
                outputTokens: 30,
                cachedReadTokens: 500,
                cacheCreationTokens: 100,
                reasoningTokens: 15,
              },
            },
          },
        ],
      ],
      { readOnly: true, ownToolsOnly: true },
    );

    expect(end).toMatchObject({ type: "turn.completed", stopReason: "end_turn" });
    expect(usageEvents.at(-1)?.usage).toEqual({
      inputTokens: 2150,
      outputTokens: 50,
      cachedInputTokens: 700,
      cacheWriteTokens: 150,
      reasoningTokens: 25,
    });
  });

  it("keeps reported usage when a turn is interrupted", async () => {
    const { end, usageEvents } = await runTurn([
      [
        {
          stopReason: "cancelled",
          _meta: {
            usage: {
              inputTokens: 800,
              outputTokens: 12,
              cachedReadTokens: 200,
              cacheCreationTokens: 0,
              reasoningTokens: 5,
            },
          },
        },
      ],
    ]);

    expect(end).toMatchObject({ type: "turn.interrupted", reason: "user" });
    expect(usageEvents.at(-1)?.usage).toEqual({
      inputTokens: 600,
      outputTokens: 12,
      cachedInputTokens: 200,
      cacheWriteTokens: 0,
      reasoningTokens: 5,
    });
  });

  it("answers with _meta.usage by default in fake-grok", async () => {
    const { end, usageEvents } = await runTurn([
      [
        {
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Default." },
          },
        },
      ],
    ]);

    expect(end).toMatchObject({ type: "turn.completed", stopReason: "end_turn" });
    expect(usageEvents.at(-1)?.usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    });
  });

  it("omits missing, negative, and non-numeric counts", () => {
    expect(grokPromptUsage({ stopReason: "end_turn" })).toBeUndefined();
    expect(grokPromptUsage({ stopReason: "end_turn", _meta: { usage: null } })).toBeUndefined();
    expect(grokPromptUsage({ stopReason: "end_turn", _meta: { usage: [] } })).toBeUndefined();
    expect(
      grokPromptUsage({
        stopReason: "end_turn",
        _meta: {
          usage: {
            inputTokens: -5,
            outputTokens: Number.NaN,
            cachedReadTokens: "2560",
            cacheCreationTokens: null,
            reasoningTokens: Number.POSITIVE_INFINITY,
          },
        },
      }),
    ).toBeUndefined();
    expect(
      grokPromptUsage({
        stopReason: "end_turn",
        _meta: {
          usage: {
            inputTokens: 100,
            cachedReadTokens: -1,
            cacheCreationTokens: "bad",
            reasoningTokens: 7.4,
          },
        },
      }),
    ).toEqual({
      inputTokens: 100,
      thoughtTokens: 7,
    });
  });

  it("leaves other ACP agents without extensions.promptUsage unchanged", async () => {
    const chain = new AcpPromptChain({
      send: async () => ({
        stopReason: "end_turn",
        _meta: {
          usage: {
            inputTokens: 30395,
            outputTokens: 109,
            cachedReadTokens: 2560,
            cacheCreationTokens: 0,
            reasoningTokens: 108,
          },
        },
      }),
      canSend: () => true,
    });
    chain.begin([{ type: "text", text: "Hi" }]);
    await chain.settle();
    expect(chain.usage()).toBeUndefined();
  });
});

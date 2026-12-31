import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerCommandResults } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntigravityAdapter } from "../src/antigravity/adapter";
import { CodexUtilityModel } from "../src/codex/one-shot";
import { OneShotError } from "../src/utility";

/** What a small job uses (#150): each CLI's counts, unknown kept unknown. */

// A recorded Claude one-shot; each test sets the `result` message it ends with.
let result: Record<string, unknown> = {};
vi.mock("../src/claude/sdk", () => ({
  loadClaudeSdk: async () => ({
    query: () =>
      (async function* () {
        yield {
          type: "assistant",
          parent_tool_use_id: null,
          message: { content: [{ type: "text", text: "Fix the login form" }] },
        };
        yield { type: "result", ...result };
      })(),
  }),
}));

const { ClaudeUtilityModel } = await import("../src/claude/one-shot");
const claude = new ClaudeUtilityModel(() => ({
  kind: "node-script",
  path: process.execPath,
  script: "cli.js",
}));

describe("a Claude one-shot", () => {
  it("returns the token counts and the model its CLI reported", async () => {
    result = {
      subtype: "success",
      is_error: false,
      result: "Fix the login form",
      modelUsage: {
        "claude-haiku-4-5-20251001": {
          inputTokens: 120,
          outputTokens: 8,
          cacheReadInputTokens: 2_000,
          cacheCreationInputTokens: 0,
        },
      },
      total_cost_usd: 0.0003,
    };
    expect(await claude.runOneShot({ prompt: "Title" })).toEqual({
      text: "Fix the login form",
      model: "claude-haiku-4-5-20251001",
      usage: {
        inputTokens: 120,
        outputTokens: 8,
        cachedInputTokens: 2_000,
        cacheWriteTokens: 0,
        costUsd: 0.0003,
      },
    });
  });

  it("reports no usage when the result carries no counts (never 0)", async () => {
    result = { subtype: "success", is_error: false, result: "Fix the login form" };
    const answer = await claude.runOneShot({ prompt: "Title" });
    expect(answer).toEqual({ text: "Fix the login form", model: undefined, usage: undefined });
  });

  it("keeps what a failed job used", async () => {
    result = {
      subtype: "success",
      is_error: true,
      result: "API Error: 529 overloaded",
      usage: { input_tokens: 50, output_tokens: 0 },
    };
    const error = await claude.runOneShot({ prompt: "Title" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OneShotError);
    expect((error as OneShotError).usage).toEqual({ inputTokens: 50, outputTokens: 0 });
    expect((error as Error).message).toContain("529 overloaded");
  });
});

describe("a Codex one-shot", () => {
  const codex = new CodexUtilityModel(() => ({
    kind: "node-script",
    path: process.execPath,
    script: join(import.meta.dirname, "fixtures", "fake-codex", "app-server.mjs"),
  }));
  afterEach(() => {
    delete process.env.FAKE_CODEX_USAGE;
    delete process.env.FAKE_CODEX_REFUSES;
  });

  it("returns the thread's token counts and the model it ran on", async () => {
    // Refuses no model in use, so the turn answers "via <model>".
    process.env.FAKE_CODEX_REFUSES = "none";
    const breakdown = (input: number, cached: number, output: number) => ({
      totalTokens: input + output,
      inputTokens: input,
      cachedInputTokens: cached,
      cacheWriteInputTokens: 0,
      outputTokens: output,
      reasoningOutputTokens: 3,
    });
    process.env.FAKE_CODEX_USAGE = JSON.stringify({
      total: breakdown(900, 400, 20),
      last: breakdown(900, 400, 20),
      modelContextWindow: 200_000,
    });
    expect(await codex.runOneShot({ prompt: "Title" })).toEqual({
      text: "via gpt-configured",
      model: "gpt-configured",
      // OpenAI counts cached input inside the input: Agent Rishi's input is the rest.
      usage: {
        inputTokens: 500,
        outputTokens: 20,
        cachedInputTokens: 400,
        cacheWriteTokens: 0,
        reasoningTokens: 3,
      },
    });
  });

  it("reports no usage when Codex sends none", async () => {
    process.env.FAKE_CODEX_REFUSES = "none";
    const answer = await codex.runOneShot({ prompt: "Title" });
    expect(answer.usage).toBeUndefined();
    expect(answer.text).toBe("via gpt-configured");
  });
});

describe("an Antigravity CLI one-shot", () => {
  const keys = ["FAKE_AGY_LOG", "FAKE_AGY_SCRIPT"] as const;
  let dir = "";
  afterEach(() => {
    for (const key of keys) delete process.env[key];
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  const run = (steps: unknown[]) => {
    dir = mkdtempSync(join(tmpdir(), "agent-rishi-agy-usage-"));
    process.env.FAKE_AGY_LOG = join(dir, "log");
    process.env.FAKE_AGY_SCRIPT = join(dir, "script.json");
    writeFileSync(join(dir, "script.json"), JSON.stringify(steps));
    const fakeAgy = {
      kind: "node-script" as const,
      path: process.execPath,
      script: join(import.meta.dirname, "fixtures", "fake-agy", "agy.mjs"),
    };
    return new AntigravityAdapter({ executable: fakeAgy, home: join(dir, "home") })
      .utilityModel()
      .runOneShot({ prompt: "Title" });
  };
  const says = {
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } },
  };

  it("returns the counts its prompt result reports", async () => {
    const usage = { inputTokens: 70, outputTokens: 9, cachedReadTokens: 30, thoughtTokens: 2 };
    expect(await run([says, { stopReason: "end_turn", usage }])).toEqual({
      text: "Done",
      usage: { inputTokens: 70, outputTokens: 9, cachedInputTokens: 30, reasoningTokens: 2 },
    });
  });

  it("reports no usage when the prompt result has none", async () => {
    expect(await run([says])).toEqual({ text: "Done" });
  });
});

describe("the runner's provider.oneShot result", () => {
  const schema = RunnerCommandResults["provider.oneShot"];

  it("keeps the usage it carries", () => {
    const answer = {
      text: "Fix the login form",
      model: "haiku",
      usage: { inputTokens: 120, outputTokens: 8 },
    };
    expect(schema.parse(answer)).toEqual(answer);
    const failed = { text: "", model: "haiku", usage: { inputTokens: 5 }, failed: "overloaded" };
    expect(schema.parse(failed)).toEqual(failed);
  });

  it("still reads an older runner's answer without usage", () => {
    expect(schema.parse({ text: "Title", model: "haiku" })).toEqual({
      text: "Title",
      model: "haiku",
    });
  });
});

import { OneShotError, type ProviderAdapter, ProviderRegistry } from "@agent-rishi/providers";
import { describe, expect, it } from "vitest";
import { executeCommand, type RunnerCore } from "../src/commands";

/** `provider.oneShot` hands on what a small job used (#150). */

function core(runOneShot: () => Promise<unknown>): RunnerCore {
  const adapter = {
    id: "fake",
    utilityModel: () => ({ providerId: "fake", defaultModel: "small", runOneShot }),
  } as unknown as ProviderAdapter;
  return {
    registry: new ProviderRegistry([adapter]),
    host: {
      utilityJob: (_p: string, _d: string | undefined, run: (s: AbortSignal) => Promise<unknown>) =>
        run(new AbortController().signal),
    },
  } as unknown as RunnerCore;
}

const command = { name: "provider.oneShot", providerId: "fake", prompt: "hi" } as const;

describe("provider.oneShot", () => {
  it("answers with the counts and the model the CLI reported", async () => {
    const usage = { inputTokens: 10, outputTokens: 2 };
    const result = await executeCommand(
      core(async () => ({ text: "Title", model: "small-1", usage })),
      command,
    );
    expect(result).toEqual({ text: "Title", model: "small-1", usage });
  });

  it("answers without usage when the CLI reported none", async () => {
    const result = await executeCommand(
      core(async () => ({ text: "Title" })),
      command,
    );
    expect(result).toEqual({ text: "Title", model: "small" });
  });

  it("answers a failed job's usage with why it failed", async () => {
    const failing = async () => {
      throw new OneShotError("overloaded", { inputTokens: 7 });
    };
    expect(await executeCommand(core(failing), command)).toEqual({
      text: "",
      model: "small",
      usage: { inputTokens: 7 },
      failed: "overloaded",
    });
  });

  it("still fails a job that reported nothing", async () => {
    const failing = async () => {
      throw new OneShotError("signed out", undefined);
    };
    await expect(executeCommand(core(failing), command)).rejects.toThrow("signed out");
  });
});

import { describe, expect, it } from "vitest";
import { parseGoldenArgs } from "../src/services/evals/golden-cli";

describe("pnpm eval:golden arguments", () => {
  it("runs an agent on chosen tasks", () => {
    expect(
      parseGoldenArgs(["--provider", "opencode", "--model", "x/y", "--tasks", "gt-01,gt-02"]),
    ).toMatchObject({
      mode: "run",
      agent: { provider: "opencode", model: "x/y" },
      taskIds: ["gt-01", "gt-02"],
      variant: "opencode-x-y",
      install: true,
    });
  });

  it("checks the dataset without an agent", () => {
    expect(parseGoldenArgs(["--check", "--no-install"])).toMatchObject({
      mode: "check",
      install: false,
    });
  });

  it("compares with the memory, up to a cost", () => {
    const run = ["--provider", "claude", "--memory"];
    expect(parseGoldenArgs([...run, "--repeat", "3", "--max-cost", "2.5"])).toMatchObject({
      mode: "run",
      variant: "claude-memory",
      memory: { repeat: 3, maxCostUsd: 2.5 },
    });
    expect(parseGoldenArgs(["--provider", "claude"])).toMatchObject({ memory: null });
    // It spends twice as much: never without a limit.
    expect(() => parseGoldenArgs(run)).toThrow(/--max-cost/);
    for (const bad of [
      ["--repeat", "0"],
      ["--repeat", "1.5"],
      ["--baseline", "x.json"],
    ]) {
      expect(() => parseGoldenArgs([...run, "--max-cost", "1", ...bad])).toThrow();
    }
    expect(() => parseGoldenArgs(["--provider", "claude", "--max-cost", "1"])).toThrow(/--memory/);
  });

  it("refuses a run without a provider, and unknown options", () => {
    expect(() => parseGoldenArgs([])).toThrow(/--provider/);
    expect(() => parseGoldenArgs(["--provider", "claude", "--effort", "huge"])).toThrow();
    expect(() => parseGoldenArgs(["--fast"])).toThrow();
  });
});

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

  it("refuses a run without a provider, and unknown options", () => {
    expect(() => parseGoldenArgs([])).toThrow(/--provider/);
    expect(() => parseGoldenArgs(["--provider", "claude", "--effort", "huge"])).toThrow();
    expect(() => parseGoldenArgs(["--fast"])).toThrow();
  });
});

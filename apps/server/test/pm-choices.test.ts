import type { ModelInfo, ProviderInfo } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { type PmModelChoiceDeps, resolvePmModelSelection } from "../src/services/models/pm-choices";

const provider = (id: string, models: string[]) =>
  ({
    id,
    displayName: id,
    models: models.map((m) => ({ id: m, label: m }) as ModelInfo),
  }) as ProviderInfo;

const deps = (extra: Partial<PmModelChoiceDeps> = {}): PmModelChoiceDeps => ({
  connections: () => [],
  providers: () => [
    provider("claude", ["opus"]),
    provider("opencode", ["opencode/big-pickle", "opencode/mimo"]),
  ],
  connected: () => true,
  ...extra,
});

/** The model a PM's `start_session` runs on. */
describe("resolvePmModelSelection", () => {
  it("finds a CLI's model asked for without naming the CLI", () => {
    const found = resolvePmModelSelection(deps(), null, { model: "opencode/mimo" });
    expect(found).toMatchObject({
      kind: "selected",
      target: { provider: "opencode", model: "opencode/mimo", connectionId: null },
      fallbackFrom: null,
    });
  });

  it("takes a model named without its provider when the CLI lists only one such", () => {
    const named = { provider: "opencode", model: "mimo" };
    expect(resolvePmModelSelection(deps(), null, named)).toMatchObject({
      kind: "selected",
      target: { provider: "opencode", model: "opencode/mimo" },
      fallbackFrom: null,
    });
    expect(resolvePmModelSelection(deps(), null, { model: "mimo" })).toMatchObject({
      target: { provider: "opencode", model: "opencode/mimo" },
    });
    // Two providers have it: guessing could pick the paid one, so it stays as it was asked.
    const two = deps({ providers: () => [provider("opencode", ["opencode/mimo", "other/mimo"])] });
    expect(resolvePmModelSelection(two, null, named)).toMatchObject({ target: { model: "mimo" } });
  });

  it("falls back to the model the owner chose for agents, not the CLI's own default", () => {
    const roleDefault = { provider: "opencode", model: "opencode/big-pickle" };
    const found = resolvePmModelSelection(deps({ roleDefault }), null, { model: "nobody/has-it" });
    expect(found).toMatchObject({
      kind: "selected",
      target: { provider: "opencode", model: "opencode/big-pickle" },
      fallbackFrom: { detail: "Requested model is not available" },
    });
    // Also when the project names that CLI as its own default.
    const project = { id: "p", path: "/nowhere", defaultProvider: "opencode" as const };
    const same = resolvePmModelSelection(deps({ roleDefault }), project, { model: "nobody/has" });
    expect(same).toMatchObject({ target: { model: "opencode/big-pickle" } });
  });
});

import type { ErrorKind, PlanningRun, Project } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionPlanningModels } from "../src/services/teams/planning-models";

const NOW = Date.parse("2026-11-10T10:00:00.000Z");
const project = { id: "p1", defaultProvider: null } as unknown as Project;
const run = { id: "r1", stage: "research", planProvider: null } as unknown as PlanningRun;

type Failed = { provider: string; kind: ErrorKind; runId?: string; ago?: number; opened?: boolean };

function models(failed: Failed[], own: string | null = null) {
  const sessions = failed.map((f, i) => ({
    id: `s${i}`,
    provider: f.provider,
    connectionId: null,
    team: { teamId: "planning", runId: f.runId ?? "r1", roleId: "researcher" },
    updatedAt: new Date(NOW - (f.ago ?? 0)).toISOString(),
    startError: f.opened === false ? { message: "no", kind: f.kind } : null,
  }));
  const at = (id: string) => failed[Number(id.slice(1))];
  return new SessionPlanningModels({
    repo: {
      list: () => sessions,
      latestRootTurnId: (s: { id: string }) => (at(s.id)?.opened === false ? null : `t-${s.id}`),
      turn: (id: string) => ({ error: { message: "no", kind: at(id)?.kind } }),
    },
    runner: {
      isConnected: () => true,
      providers: () =>
        ["claude", "codex", "opencode"].map((id) => ({
          id,
          models: [],
          capabilities: { readOnly: true },
        })),
    },
    sessions: { budgetHolds: () => [], configuredProvider: () => own },
    routing: { candidates: () => [], ready: () => true },
    models: { refusal: () => null },
    toolKindsRequired: () => false,
  } as never);
}
const chosen = (failed: Failed[], own?: string | null) => {
  const c = models(failed, own).choose(run, project);
  return "target" in c ? c.target.provider : c.reason;
};

describe("which provider a planning step runs on", () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  afterEach(() => vi.setSystemTime(NOW));

  it("is the one the user gave agents, else the runner's first", () => {
    expect(chosen([])).toBe("claude");
    expect(chosen([], "opencode")).toBe("opencode");
  });

  it("isn't one that refused this run lately, in a turn or before it opened", () => {
    expect(chosen([{ provider: "claude", kind: "auth" }])).toBe("codex");
    expect(
      chosen([
        { provider: "claude", kind: "auth", opened: false },
        { provider: "codex", kind: "model_refused" },
      ]),
    ).toBe("opencode");
    expect(chosen([{ provider: "opencode", kind: "model_refused" }], "opencode")).toBe("claude");
  });

  it("comes back after an hour, and other runs' or other failures don't count", () => {
    expect(chosen([{ provider: "claude", kind: "auth", ago: 61 * 60_000 }])).toBe("claude");
    expect(chosen([{ provider: "claude", kind: "auth", runId: "r2" }])).toBe("claude");
    expect(chosen([{ provider: "claude", kind: "transient" }])).toBe("claude");
  });

  it("waits, with the inbox's notice, when every one refused", () => {
    const all = ["claude", "codex", "opencode"].map((provider) => ({
      provider,
      kind: "auth" as const,
    }));
    expect(chosen(all)).toBe("no_eligible_model");
  });
});

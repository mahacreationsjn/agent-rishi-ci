import type {
  AgentEvent,
  Connection,
  Project,
  RoleTemplateModel,
  Settings,
} from "@agent-rishi/contracts";
import { RoleTemplateFile, teamApprovalInboxId } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RoutingService } from "../src/services/models/routing";
import {
  SessionPlanningModels,
  type TeamModelObservation,
} from "../src/services/teams/planning-models";
import { sampleSession } from "./helpers";
import { type RoleStart, teamProject } from "./support/team-project";

const wait = { timeout: 8_000, interval: 25 };
const connection = (over: Partial<Connection> = {}) =>
  ({
    id: `con_${"a".repeat(32)}`,
    name: "Sarvam AI",
    provider: "sarvam-ai",
    baseUrl: null,
    vaultItemId: `vlt_${"b".repeat(32)}`,
    level: "verified",
    models: [{ id: "sarvam-105b", name: null, manual: false, toolCheck: null }],
    ...over,
  }) as unknown as Connection;
const exact = (over: object = {}) => ({
  source: "connection:Sarvam AI",
  model: "sarvam-105b",
  ...over,
});
const role = (id: string, model: object = {}, over: object = {}) => ({
  kind: "role_template",
  version: 1,
  id,
  name: id,
  instructions: "Check the facts",
  model: { capability: "code-agent", ...model },
  rights: ["read-repository"],
  report: [{ name: "notes", type: "string" }],
  ...over,
});

describe("a role file that names one exact model", () => {
  const read = (model: object) => RoleTemplateFile.safeParse(role("reviewer", model)).success;

  it("gives a sign-in or a connection by name, a model, and the least proof that will do", () => {
    expect(read({ exact: exact({ proof: "answer", answersAs: ["sarvam-105b-0901"] }) })).toBe(true);
    expect(read({ exact: { source: "sign-in:claude", model: "opus" } })).toBe(true);
    for (const wrong of [
      { source: "sarvam-ai", model: "sarvam-105b" },
      { source: "connection:", model: "sarvam-105b" },
      { source: "sign-in:claude", model: "" },
      { source: "sign-in:claude", model: "claude-*" },
      exact({ proof: "trust me" }),
    ]) {
      expect(read({ exact: wrong }), JSON.stringify(wrong)).toBe(false);
    }
  });

  it("may ask for another provider than a role before it, but no other preference", () => {
    const other = { kind: "different-provider", from: "planner" };
    expect(read({ exact: exact(), preference: other })).toBe(true);
    expect(read({ exact: exact(), preference: { kind: "cheaper" } })).toBe(false);
  });
});

describe("where a role with one exact model runs", () => {
  interface Setup {
    connections?: Connection[];
    limited?: string;
    refused?: string;
    budget?: boolean;
    providers?: string[];
  }
  const choose = (
    model: Partial<RoleTemplateModel>,
    setup: Setup = {},
    excluded: string[] = [],
  ) => {
    const connections = () => setup.connections ?? [connection()];
    const providers = () =>
      (setup.providers ?? ["claude", "codex", "opencode"]).map((id) => ({
        id,
        displayName: id,
        models: [],
        capabilities: { readOnly: true },
      }));
    const routing = new RoutingService({
      settings: () =>
        ({
          routing: { agent: [{ source: "sign-in:codex", model: "gpt-6-luna" }] },
        }) as unknown as Settings,
      providers: providers as never,
      connected: () => true,
      connections,
      refusal: (target) => (target.model === setup.refused ? "The company doesn't allow it" : null),
      limited: (source) => (source === setup.limited ? { until: null } : null),
    });
    return new SessionPlanningModels({
      repo: { list: () => [] },
      runner: { isConnected: () => true, providers, apiConnections: () => true },
      sessions: {
        budgetHolds: () => (setup.budget ? [{ budgetId: "b", reason: "used up" }] : []),
        configuredProvider: () => null,
      },
      routing,
      models: { refusal: () => null },
      connections,
      toolKindsRequired: () => false,
    } as never).chooseRole({ id: "p", defaultProvider: null } as unknown as Project, {
      team: { teamId: "t", runId: "r", roleId: "reviewer" },
      excluded,
      model: { capability: "code-agent", ...model } as RoleTemplateModel,
    });
  };
  const sarvam = { provider: "opencode", model: "sarvam-105b", connectionId: connection().id };

  it("is that source and model, not the first of the owner's list", () => {
    expect(choose({})).toEqual({
      target: { provider: "codex", model: "gpt-6-luna", connectionId: null },
    });
    expect(choose({ exact: exact() })).toEqual({ target: sarvam });
    expect(choose({ exact: { source: "sign-in:claude", model: "opus" } })).toEqual({
      target: { provider: "claude", model: "opus", connectionId: null },
    });
  });

  it("waits and says why when it can't run there, and never falls back", () => {
    const reason = (setup: Setup, excluded?: string[]) => {
      const chosen = choose({ exact: exact() }, setup, excluded);
      if ("target" in chosen) throw new Error(`ran on ${JSON.stringify(chosen.target)}`);
      expect(chosen.status).toBe(setup.budget ? "waiting_budget" : "waiting_model");
      return chosen.reason;
    };
    expect(reason({ limited: `connection:${connection().id}` })).toMatch(
      /^exact_model_unavailable:Sarvam AI \(sarvam-105b\): .*usage limit/,
    );
    expect(reason({ refused: "sarvam-105b" })).toContain("The company doesn't allow it");
    expect(reason({ connections: [] })).toContain('no connection is named "Sarvam AI"');
    const twice = [connection(), connection({ id: `con_${"c".repeat(32)}` })];
    expect(reason({ connections: twice })).toContain('two connections are named "Sarvam AI"');
    // A model whose name only starts the same is another model.
    const models = [{ id: "sarvam-105b-conversations" }] as Connection["models"];
    expect(reason({ connections: [connection({ models })] })).toContain("doesn't list it");
    expect(reason({}, ["opencode"])).toContain("same_provider");
    expect(reason({ budget: true })).toBe("usage_budget");
  });
});

const finished = (
  { provider }: RoleStart,
  answered: string[],
  proof: "asked" | "cli" | "answer" = "answer",
  aliases: Record<string, string> = {},
): TeamModelObservation => ({
  state: "finished",
  provider,
  report: { notes: "N" },
  model: { source: "Sarvam AI", asked: "sarvam-105b", answered, proof },
  aliases,
});

describe("a team run with an exact model", () => {
  let project: Awaited<ReturnType<typeof teamProject>>;
  let connections: Connection[];
  const research = { kind: "role", id: "research", role: "reviewer" };
  const team = (steps: unknown[]) => ({ kind: "team", version: 1, id: "t", name: "Team", steps });
  beforeEach(async () => {
    connections = [connection()];
    project = await teamProject({}, () => connections);
    project.write("reviewer", role("reviewer", { exact: exact() }));
    project.write("t", team([research, { kind: "owner_approval", id: "ok", title: "Decide" }]));
  });
  afterEach(() => project.close());

  it("keeps which model answered with the report, and shows the owner", async () => {
    const { service } = project.run((s) => finished(s, ["sarvam-105b"]));
    const { id } = service.create(project.projectId, "t", "Look");
    await expect.poll(() => service.get(id).status, wait).toBe("awaiting_approval");
    expect(service.get(id).reports[0]?.model).toEqual({
      source: "Sarvam AI",
      asked: "sarvam-105b",
      answered: ["sarvam-105b"],
      proof: "answer",
    });
    const card = project.server.services.inbox.get(teamApprovalInboxId(id));
    expect(card.body).toContain("Model: sarvam-105b (Sarvam AI), named in the API's own answers");
  });

  it("stops with both names when another model answered, and doesn't ask again", async () => {
    const { service, starts } = project.run((s) => finished(s, ["sarvam-105b", "sarvam-30b"]));
    const { id } = service.create(project.projectId, "t", "Look");
    await expect.poll(() => service.get(id).status, wait).toBe("queued");
    expect(service.get(id).reason).toBe("other_model_answered:sarvam-105b:sarvam-30b");
    expect(service.get(id).reports).toEqual([]);
    expect(starts).toHaveLength(1);
  });

  it("says so in a loop's last review too, and spends no round on it", async () => {
    project.write("planner", role("planner"));
    const accepted = { report: [{ name: "accepted", type: "boolean" }] };
    project.write("reviewer", role("reviewer", { exact: exact() }, accepted));
    const review = { kind: "review_loop", id: "review", planner: "planner", reviewer: "reviewer" };
    project.write("t", team([{ ...review, maxRounds: 1, approveField: "accepted" }]));
    const { service } = project.run(
      (s) =>
        s.team.roleId === "planner"
          ? finished(s, [])
          : { ...finished(s, ["another"]), report: { accepted: true } },
      { codex: [], claude: [] },
    );
    const { id } = service.create(project.projectId, "t", "Look");
    await expect.poll(() => service.get(id).status, wait).toBe("queued");
    expect(service.get(id)).toMatchObject({
      reason: "other_model_answered:sarvam-105b:another",
      loop: { phase: "review", reviews: 0 },
    });
  });

  it("takes the full name an alias stands for, and names the file allows", async () => {
    // Claude Code's session goes by the full name once it runs, whatever it was asked for.
    const alias = { source: "sign-in:claude", model: "opus", answersAs: ["m-0901"] };
    project.write("reviewer", role("reviewer", { exact: alias }));
    const { service } = project.run((s) =>
      finished(s, ["m-0901", "m-full"], "cli", { opus: "m-full[1m]", haiku: "m-small" }),
    );
    const { id } = service.create(project.projectId, "t", "Look");
    await expect.poll(() => service.get(id).status, wait).toBe("awaiting_approval");
    expect(service.get(id).reports[0]?.model?.asked).toBe("opus");
    // Another alias's model is another model.
    await service.stop();
    const other = project.run((s) => finished(s, ["m-small"], "cli", { haiku: "m-small" }));
    const again = other.service.create(project.projectId, "t", "Look");
    await expect.poll(() => other.service.get(again.id).status, wait).toBe("queued");
    expect(other.service.get(again.id).reason).toBe("other_model_answered:opus:m-small");
  });

  it("isn't satisfied with less proof than the file demands", async () => {
    project.write("reviewer", role("reviewer", { exact: exact({ proof: "answer" }) }));
    const { service, starts } = project.run((s) => finished(s, ["sarvam-105b"], "asked"));
    const { id } = service.create(project.projectId, "t", "Look");
    await expect.poll(() => service.get(id).status, wait).toBe("queued");
    expect(service.get(id).reason).toBe("model_not_proven:sarvam-105b");
    expect(starts).toHaveLength(1);
  });

  it("leaves a role without an exact model as it was", async () => {
    project.write("reviewer", role("reviewer"));
    const { service } = project.run((s) => finished(s, ["anything"], "asked"));
    const { id } = service.create(project.projectId, "t", "Look");
    await expect.poll(() => service.get(id).status, wait).toBe("awaiting_approval");
    expect(service.get(id).reports[0]?.model?.answered).toEqual(["anything"]);
  });

  it("refuses a file that asks for what its source can't give, before any run", () => {
    const { service } = project.run((s) => finished(s, []));
    const unavailable = (model: object, over = {}) => {
      project.write("reviewer", role("reviewer", { exact: model }, over));
      return service.catalog(project.projectId).teams[0]?.unavailable;
    };
    expect(unavailable(exact({ proof: "answer" }))).toBeNull();
    expect(unavailable({ source: "sign-in:claude", model: "opus", proof: "cli" })).toBeNull();
    expect(unavailable({ source: "sign-in:claude", model: "opus", proof: "answer" })).toContain(
      'can\'t give the proof "answer"',
    );
    for (const cli of ["antigravity", "gemini", "opencode"]) {
      const model = { source: `sign-in:${cli}`, model: "m", proof: "cli" };
      expect(unavailable(model), cli).toContain('can\'t give the proof "cli"');
    }
    expect(unavailable(exact({ source: "connection:Other" }))).toContain('is named "Other"');
    // Without a key it is reached directly, so nothing reads its answers.
    connections = [connection({ vaultItemId: null })];
    expect(unavailable(exact({ proof: "answer" }))).toContain('can\'t give the proof "answer"');
  });

  it("refuses one exact model for a step of several families", () => {
    const step = { kind: "parallel_validate", id: "v", role: "reviewer", families: ["a", "b"] };
    project.write("t", team([step]));
    const { service } = project.run((s) => finished(s, []));
    expect(service.catalog(project.projectId).teams[0]?.unavailable).toContain("several families");
  });

  describe("outside the owner's own list", () => {
    const codex = { source: "sign-in:codex" as const, model: "gpt-6-luna" };
    const sarvam = { source: `connection:${connection().id}` as const, model: "sarvam-105b" };

    it("asks for approval first and names the model", async () => {
      project.agentModels = [codex];
      const { service, starts } = project.run((s) => finished(s, ["sarvam-105b"]));
      const run = service.create(project.projectId, "t", "Look");
      expect(run.status).toBe("awaiting_approval");
      const card = project.server.services.inbox.get(teamApprovalInboxId(run.id));
      expect(card.body).toContain(
        "reviewer runs on sarvam-105b (Sarvam AI), which isn't in your list of models for agents",
      );
      await new Promise((done) => setTimeout(done, 200));
      expect(starts).toHaveLength(0);
      service.decide(run.id, { gateId: run.gateId ?? "", action: "approve" });
      await expect.poll(() => service.get(run.id).reports.length, wait).toBe(1);
    });

    it("asks nothing when the list has it, or is empty", async () => {
      for (const list of [[codex, sarvam], []]) {
        project.agentModels = list;
        const { service } = project.run((s) => finished(s, ["sarvam-105b"]));
        expect(service.create(project.projectId, "t", "Look").status).toBe("ready");
        await service.stop();
      }
    });

    it("asks before the step when the owner takes it off the list meanwhile", async () => {
      project.write("t", team([research, { ...research, id: "again" }]));
      project.agentModels = [sarvam];
      const { service, starts } = project.run((s) => {
        project.agentModels = [codex];
        return finished(s, ["sarvam-105b"]);
      });
      const { id } = service.create(project.projectId, "t", "Look");
      await expect.poll(() => service.get(id).status, wait).toBe("awaiting_approval");
      expect(service.get(id).reports).toHaveLength(1);
      expect(starts).toHaveLength(1);
      service.decide(id, { gateId: service.get(id).gateId ?? "", action: "approve" });
      await expect.poll(() => service.get(id).status, wait).toBe("completed");
    });

    it("asks again for a model taken off it, although the run was approved for its rights", async () => {
      const rights = { rights: ["read-repository", "use-web"] };
      project.write("reviewer", role("reviewer", { exact: exact() }, rights));
      project.write("t", team([research, { ...research, id: "again" }]));
      project.agentModels = [sarvam];
      const { service, starts } = project.run((s) => {
        project.agentModels = [codex];
        return finished(s, ["sarvam-105b"]);
      });
      const run = service.create(project.projectId, "t", "Look");
      const first = project.server.services.inbox.get(teamApprovalInboxId(run.id));
      expect(first.body).not.toContain("in your list of models");
      service.decide(run.id, { gateId: run.gateId ?? "", action: "approve" });
      await expect.poll(() => service.get(run.id).reports.length, wait).toBe(1);
      await expect.poll(() => service.get(run.id).status, wait).toBe("awaiting_approval");
      expect(service.get(run.id).gateId).not.toBe(run.gateId);
      expect(starts).toHaveLength(1);
    });
  });

  it("reads what answered from the session's own turn", () => {
    const { db, store, sessionRepo, sessions } = project.server.services;
    const observe = (usage: object, over: object = {}) => {
      const id = `s-${Math.random()}`;
      const session = { ...sampleSession, id, projectId: "p", scope: { projectId: "p" }, ...over };
      store.append([{ type: "session.created", sessionId: id, payload: { session } }]);
      const t = { threadId: "root", turnId: "turn" };
      const item = { id: "i", kind: "assistant_message", status: "completed", text: '{"a":1}' };
      const events = [
        { type: "thread.started", thread: { id: "root" } },
        { type: "turn.started", ...t },
        { type: "item.completed", ...t, item },
        { type: "usage.updated", ...t, usage: { inputTokens: 5, ...usage } },
        { type: "turn.completed", ...t },
      ] as AgentEvent[];
      store.append(
        events.map((payload) => ({
          type: `agent.${payload.type}`,
          sessionId: id,
          payload,
        })) as never,
      );
      return new SessionPlanningModels({
        db,
        repo: sessionRepo,
        sessions,
        connections: () => connections,
        runner: {
          providers: () => [
            { id: "claude", models: [{ id: "opus", resolvedId: "claude-opus-5-5" }] },
          ],
        },
      } as never).observe(id);
    };
    const answered = { models: ["claude-opus-5-5"], known: "cli" };
    expect(observe({ answered }, { provider: "claude", model: "claude-opus-5-5" })).toMatchObject({
      state: "finished",
      model: {
        source: "claude",
        asked: "claude-opus-5-5",
        answered: ["claude-opus-5-5"],
        proof: "cli",
      },
      aliases: { opus: "claude-opus-5-5" },
    });
    const onKey = { provider: "opencode", model: "sarvam-105b", connectionId: connection().id };
    expect(observe({}, onKey)).toMatchObject({
      model: { source: "Sarvam AI", asked: "sarvam-105b", answered: [], proof: "asked" },
    });
  });
});

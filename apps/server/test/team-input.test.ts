import type { AgentEvent, Connection } from "@agent-rishi/contracts";
import { RoleTemplateFile, TeamDefinitionFile, teamApprovalInboxId } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SessionPlanningModels,
  type TeamModelObservation,
} from "../src/services/teams/planning-models";
import { inputTooLarge } from "../src/services/teams/team-input";
import { sampleSession } from "./helpers";
import { finished, type RoleStart, teamProject } from "./support/team-project";

const wait = { timeout: 8_000, interval: 25 };
const text = (name: string, over: object = {}) => ({ name, type: "string", ...over });
const role = (id: string, report: object[], over: object = {}) => ({
  kind: "role_template",
  version: 1,
  id,
  name: id,
  instructions: "Check the facts",
  model: { capability: "code-agent" },
  rights: ["read-repository"],
  report,
  ...over,
});
const team = (steps: unknown[]) => ({ kind: "team", version: 1, id: "t", name: "Team", steps });
const step = (id: string, over: object = {}) => ({ kind: "role", id, role: id, ...over });
const signOff = { kind: "owner_approval", id: "ok", title: "Decide" };

let project: Awaited<ReturnType<typeof teamProject>>;
beforeEach(async () => {
  project = await teamProject();
  project.write("design", role("design", [text("proposal"), text("notes")]));
  project.write("critic", role("critic", [text("verdict")]));
});
afterEach(async () => {
  // A session's first message is looked at for a title right after it is stored.
  await new Promise((done) => setImmediate(done));
  await project.close();
});

/** What each role answers; `big` characters of notes nobody asked for. */
const answers =
  (big = 0, compacted?: "no" | "reading" | "input") =>
  ({ provider, team: { roleId } }: RoleStart): TeamModelObservation => ({
    state: "finished",
    provider,
    report:
      roleId === "critic"
        ? { verdict: "fine" }
        : { proposal: "PLAN", notes: `N${"x".repeat(big)}` },
    ...(compacted ? { compacted } : {}),
  });
const start = (
  answer: Parameters<typeof project.run>[0],
  models?: Parameters<typeof project.run>[1],
) => {
  const { service, starts } = project.run(answer, models);
  const { id } = service.create(project.projectId, "t", "Look");
  return { service, starts, id, run: () => service.get(id) };
};

describe("an input that names the fields it needs", () => {
  const critic = (fields: string[]) => step("critic", { inputs: [{ step: "design", fields }] });

  it("gives the role those and no others", async () => {
    project.write("t", team([step("design"), critic(["proposal"])]));
    const { run, starts } = start(answers(50));
    await expect.poll(() => run().status, wait).toBe("completed");
    expect(starts[1]?.prompt).toContain("PLAN");
    expect(starts[1]?.prompt).not.toContain("Nxxx");
    // The run still says which report it was.
    expect(run().reports[1]?.inputReportIds).toEqual([run().reports[0]?.id]);
  });

  it("may still be just the step, for the whole report", async () => {
    project.write("t", team([step("design"), step("critic", { inputs: ["design"] })]));
    const { run, starts } = start(answers(50));
    await expect.poll(() => run().status, wait).toBe("completed");
    expect(starts[1]?.prompt).toContain("Nxxx");
  });

  it("is refused for a step or a field that isn't there, before any run", () => {
    const parses = (steps: unknown[]) => TeamDefinitionFile.safeParse(team(steps)).success;
    expect(parses([step("design"), critic(["proposal"])])).toBe(true);
    expect(parses([critic(["proposal"]), step("design")])).toBe(false);
    expect(parses([step("design"), critic([])])).toBe(false);
    const twice = step("critic", { inputs: ["design", { step: "design", fields: ["notes"] }] });
    expect(parses([step("design"), twice])).toBe(false);

    const { service } = project.run(answers());
    const unavailable = (steps: unknown[]) => {
      project.write("t", team(steps));
      return service.catalog(project.projectId).teams[0]?.unavailable;
    };
    expect(unavailable([step("design"), critic(["proposal"])])).toBeNull();
    expect(unavailable([step("design"), critic(["proposal", "risks"])])).toBe(
      'Step "critic" asks step "design" for "risks", which its report doesn\'t have',
    );
    const validate = { kind: "parallel_validate", id: "v", role: "critic", families: ["a", "b"] };
    const after = (field: string) => step("critic", { inputs: [{ step: "v", fields: [field] }] });
    expect(unavailable([validate, after("disagreements")])).toBeNull();
    expect(unavailable([validate, after("verdict")])).toContain('for "verdict"');
  });
});

describe("a report field with a longest length", () => {
  it("is asked again when it is longer, and told so", async () => {
    project.write("critic", role("critic", [text("verdict", { maxChars: 10 })]));
    project.write("t", team([step("critic")]));
    const { run, starts } = start(({ provider }) =>
      finished(provider, { verdict: "x".repeat(starts.length === 1 ? 11 : 10) }),
    );
    await expect.poll(() => run().status, wait).toBe("completed");
    expect(starts).toHaveLength(2);
    expect(starts[0]?.prompt).toContain('"maxLength":10');
    expect(starts[1]?.prompt).toContain("not accepted");
    expect(starts[1]?.prompt).toContain("at verdict");
  });

  it("is for text only", () => {
    const reads = (field: object) => RoleTemplateFile.safeParse(role("a", [field])).success;
    expect(reads(text("a", { maxChars: 500 }))).toBe(true);
    expect(reads({ name: "a", type: "number", maxChars: 500 })).toBe(false);
    expect(reads(text("a", { maxChars: 0 }))).toBe(false);
  });
});

describe("an input that doesn't fit the model", () => {
  beforeEach(() => {
    project.write("t", team([step("design"), step("critic", { inputs: ["design"] }), signOff]));
  });

  it("stops the run before anything is spent, with the size of each input", async () => {
    // Of 80,000, the CLI's own part is 40,000 and half of the rest is for the prompt: 63,000
    // characters are some 21,000 tokens.
    project.window = 80_000;
    const { run, starts } = start(answers(63_000));
    await expect.poll(() => run().status, wait).toBe("queued");
    expect(starts.map((s) => s.team.roleId)).toEqual(["design"]);
    expect(run().reason).toMatch(/^input_too_large:21\d\d\d:20000:design=210\d\d$/);
    expect(run().active).toBeNull();
  });

  it("lets it through where it fits, and keeps how big it was", async () => {
    project.window = 100_000;
    const { run } = start(answers(63_000, "no"));
    await expect.poll(() => run().status, wait).toBe("awaiting_approval");
    const context = run().reports[1]?.context;
    expect(context).toMatchObject({ window: 100_000, compacted: "no" });
    expect(context?.tokens).toBeGreaterThan(21_000);
    expect(context?.tokens).toBeLessThan(22_500);
  });

  it("would have stopped the trial's reviewer, and none of its other steps", () => {
    const fits = (bytes: number, window: number) =>
      inputTooLarge({ tokens: Math.ceil(bytes / 3), window }, []) === null;
    for (const all of [231_186, 236_938, 245_219, 253_199]) expect(fits(all, 128_000)).toBe(false);
    for (const small of [4_270, 4_676, 18_029]) expect(fits(small, 128_000)).toBe(true);
    // The researchers' last round, on their own models.
    for (const window of [258_400, 1_000_000, 1_048_576]) expect(fits(160_000, window)).toBe(true);
    // Measured with OpenCode: of 56,000 tokens, 10,709 were lost before the role did anything.
    expect(fits(3 * 10_709, 56_000)).toBe(false);
    // A small window still takes a short task.
    expect(fits(3 * 1_600, 32_000)).toBe(true);
    expect(fits(3 * 1_601, 32_000)).toBe(false);
  });

  it("counts Telugu by its bytes, one token a letter", async () => {
    project.window = 80_000;
    const { run } = start(({ provider }) =>
      finished(provider, { proposal: "అ".repeat(21_000), notes: "" }),
    );
    await expect.poll(() => run().status, wait).toBe("queued");
    expect(run().reason).toMatch(/^input_too_large:21\d\d\d:20000:/);
  });

  it("guesses no window: the report says that the size wasn't checked", async () => {
    project.window = null;
    const { run } = start(answers(63_000));
    await expect.poll(() => run().status, wait).toBe("awaiting_approval");
    expect(run().reports[1]?.context?.window).toBeNull();
    const card = project.server.services.inbox.get(teamApprovalInboxId(run().id));
    expect(card.body).toContain("Its input's size wasn't checked");
  });

  it("stops validators at once too, and none starts", async () => {
    const validate = { kind: "parallel_validate", id: "v", role: "critic", families: ["a", "b"] };
    project.write("t", team([step("design"), { ...validate, inputs: ["design"] }]));
    project.window = 80_000;
    const models = ["model-a", "model-b"].map((id) => ({ id, label: id, efforts: [] }));
    const { run, starts } = start(answers(63_000), { codex: models });
    await expect.poll(() => run().status, wait).toBe("queued");
    expect(run().reason).toMatch(/^input_too_large:/);
    expect(starts).toHaveLength(1);
  });
});

describe("a step whose context was compacted", () => {
  it("isn't accepted when that lost its input, and isn't asked again", async () => {
    project.write("t", team([step("critic")]));
    const { run, starts } = start(answers(0, "input"));
    await expect.poll(() => run().status, wait).toBe("queued");
    expect(run()).toMatchObject({ reason: "input_lost", reports: [] });
    expect(starts).toHaveLength(1);
  });

  it("isn't asked again either when its answer had the wrong shape as well", async () => {
    project.write("t", team([step("critic")]));
    const failed = { state: "failed", counted: true, reason: "invalid_planning_report" } as const;
    const { run, starts } = start(() => ({ ...failed, compacted: "input" }));
    await expect.poll(() => run().status, wait).toBe("queued");
    expect(run().reason).toBe("input_lost");
    expect(starts).toHaveLength(1);
  });

  it("is accepted and marked when it only lost what it had read itself", async () => {
    project.write("t", team([step("design"), step("critic", { inputs: ["design"] }), signOff]));
    const { run, starts } = start(answers(0, "reading"));
    await expect.poll(() => run().status, wait).toBe("awaiting_approval");
    expect(run().reports[0]?.context?.compacted).toBe("reading");
    // The next role reads the mark, and so does the owner.
    expect(starts[1]?.prompt).toContain('"compacted":"reading"');
    const card = project.server.services.inbox.get(teamApprovalInboxId(run().id));
    expect(card.body).toContain("Its context was compacted while it worked");
  });

  it("spends no review round, and the review is what goes on when resumed", async () => {
    project.write("reviewer", role("reviewer", [{ name: "accepted", type: "boolean" }]));
    const review = { kind: "review_loop", id: "review", planner: "design", reviewer: "reviewer" };
    project.write("t", team([{ ...review, maxRounds: 1, approveField: "accepted" }]));
    let compacted: "input" | "no" = "input";
    const reviewed = ({ provider }: RoleStart): TeamModelObservation => ({
      ...{ state: "finished", provider, report: { accepted: true } },
      compacted,
    });
    const { run, starts, service, id } = start(
      (s) => (s.team.roleId === "design" ? answers()(s) : reviewed(s)),
      { codex: [], claude: [] },
    );
    await expect.poll(() => run().status, wait).toBe("queued");
    expect(run()).toMatchObject({ reason: "input_lost", loop: { phase: "review", reviews: 0 } });
    compacted = "no";
    service.resume(id);
    await expect.poll(() => run().status, wait).toBe("completed");
    expect(starts.map((s) => s.team.roleId)).toEqual(["design", "reviewer", "reviewer"]);
  });

  it("fails only the validator it happened to", async () => {
    const families = ["a", "b"];
    project.write("t", team([{ kind: "parallel_validate", id: "v", role: "critic", families }]));
    const models = ["model-a", "model-b"].map((id) => ({ id, label: id, efforts: [] }));
    const { run, starts } = start((s) => answers(0, s.model === "model-b" ? "input" : "no")(s), {
      codex: models,
    });
    await expect.poll(() => run().status, wait).toBe("queued");
    expect(run().parallel?.map((s) => [s.status, s.error])).toEqual([
      ["completed", null],
      ["failed", "input_lost"],
    ]);
    expect(starts).toHaveLength(2);
  });
});

describe("what a session's transcript says of its context", () => {
  type Entry = "compacted" | "answer" | { read: number } | { subagent: number };
  /** A session that got `given` characters and then did `entries`, in order. */
  const observe = (given: number, did: Entry[], over: object = {}) => {
    const entries: Entry[] = did.includes("answer") ? did : [...did, "answer"];
    const { db, store, sessionRepo, sessions } = project.server.services;
    const id = `s-${Math.random()}`;
    const session = { ...sampleSession, id, projectId: "p", scope: { projectId: "p" }, ...over };
    store.append([{ type: "session.created", sessionId: id, payload: { session } }]);
    const t = { threadId: "root", turnId: "turn" };
    const done = { status: "completed" };
    const item = (entry: Entry, i: number) =>
      entry === "answer"
        ? { kind: "assistant_message", text: '{"a":1}' }
        : entry === "compacted"
          ? { kind: "notice", level: "info", code: "context_compacted", message: "Compacted" }
          : {
              kind: "tool_call",
              toolKind: "file_read",
              toolName: "Read",
              path: `f${i}`,
              output: { text: "…", truncated: true, totalBytes: Object.values(entry)[0] },
            };
    const events = [
      { type: "thread.started", thread: { id: "root" } },
      { type: "thread.started", thread: { id: "child", parentThreadId: "root" } },
      { type: "turn.started", ...t },
      {
        type: "item.completed",
        ...t,
        item: {
          ...done,
          id: "given",
          kind: "user_message",
          input: { text: "x".repeat(given), attachments: [] },
        },
      },
      ...entries.map((entry, i) => ({
        type: "item.completed",
        ...(typeof entry === "object" && "subagent" in entry ? { ...t, threadId: "child" } : t),
        item: { ...done, id: `i${i}`, ...item(entry, i) },
      })),
      { type: "turn.completed", ...t },
    ] as AgentEvent[];
    store.append(
      events.map((payload) => ({ type: `agent.${payload.type}`, sessionId: id, payload })) as never,
    );
    const seen = new SessionPlanningModels({
      db,
      repo: sessionRepo,
      sessions,
      runner: { providers: () => [] },
    } as never).observe(id);
    return "compacted" in seen ? seen.compacted : undefined;
  };

  it("tells an input that was lost from reading that was, by which was more", () => {
    // The trial's four compacted steps, in bytes: the first was worthless, the others weren't.
    expect(observe(231_186, [{ read: 10_328 }, "compacted", { read: 300_000 }])).toBe("input");
    for (const [given, read] of [
      [4_270, 205_938],
      [4_676, 205_835],
      [18_029, 200_480],
    ] as const) {
      expect(observe(given, [{ read: read / 2 }, { read: read / 2 }, "compacted"])).toBe("reading");
    }
    expect(observe(231_186, [{ read: 10 }])).toBe("no");
  });

  it("doesn't count a compaction that came after the answer", () => {
    expect(observe(231_186, ["answer", "compacted"])).toBe("no");
    expect(observe(231_186, ["answer", "compacted", "answer"])).toBe("input");
    // The first one took the input; what came later doesn't bring it back.
    const later: Entry[] = ["compacted", { read: 500_000 }, "compacted", "answer"];
    expect(observe(231_186, later)).toBe("input");
  });

  it("counts what the session read itself, not what its subagents did", () => {
    expect(observe(50_000, [{ subagent: 90_000 }, "compacted"])).toBe("input");
  });

  it("isn't known for an agent CLI that never says it compacted", () => {
    expect(observe(10, [], { provider: "antigravity" })).toBe("unknown");
    expect(observe(10, [], { provider: "codex" })).toBe("no");
  });
});

describe("the size of a model's window", () => {
  const window = (
    target: { provider: string; model: string | null; connectionId?: string },
    exact?: { context?: number },
  ) => {
    const { db, sessionRepo } = project.server.services;
    const connections = [
      {
        id: "con_1",
        models: [{ id: "limited", limits: { context: 64_000 } }, { id: "sarvam-105b" }],
      },
    ] as unknown as Connection[];
    const listed = [{ id: "opus", resolvedId: "claude-opus-5-5" }, { id: "own" }];
    return new SessionPlanningModels({
      db,
      repo: sessionRepo,
      connections: () => connections,
      runner: {
        providers: () => [
          { id: "claude", models: listed },
          { id: "opencode", models: [{ id: "free", contextWindow: 200_000 }] },
        ],
      },
    } as never).window({ connectionId: null, ...target } as never, exact as never);
  };
  const seen = (provider: string, model: string, contextWindow: number, connectionId?: string) => {
    const id = `w-${Math.random()}`;
    const session = { ...sampleSession, id, provider, model, connectionId: connectionId ?? null };
    const usage = { contextTokens: 5, contextWindow };
    project.server.services.store.append([
      { type: "session.created", sessionId: id, payload: { session } },
      {
        type: "agent.usage.updated",
        sessionId: id,
        payload: { type: "usage.updated", threadId: "root", usage },
      },
    ] as never);
  };

  it("is what the role's file says, else the connection's or the CLI's list", () => {
    const limited = { provider: "opencode", model: "limited", connectionId: "con_1" };
    expect(window(limited)).toBe(64_000);
    expect(window(limited, { context: 9_000 })).toBe(9_000);
    expect(window({ provider: "opencode", model: "free" })).toBe(200_000);
  });

  it("is else what a session on that very model last reported, also under its full name", () => {
    const opus = { provider: "claude", model: "opus" };
    expect(window(opus)).toBeNull();
    seen("claude", "claude-haiku-5-5", 200_000);
    expect(window(opus)).toBeNull();
    seen("claude", "claude-opus-5-5", 1_000_000);
    expect(window(opus)).toBe(1_000_000);
    // The same model behind a connection may have another window.
    seen("opencode", "sarvam-105b", 32_000);
    const sarvam = { provider: "opencode", model: "sarvam-105b", connectionId: "con_1" };
    expect(window(sarvam)).toBeNull();
    seen("opencode", "sarvam-105b", 128_000, "con_1");
    expect(window(sarvam)).toBe(128_000);
    expect(window({ provider: "claude", model: null })).toBeNull();
  });
});

import type { ModelInfo } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { offeredModels } from "../src/services/teams/parallel-families";
import type { TeamModelObservation } from "../src/services/teams/planning-models";
import { sampleSession } from "./helpers";
import { type Answer, finished, teamProject } from "./support/team-project";

const wait = { timeout: 8_000, interval: 25 };
const model = (id: string): ModelInfo => ({ id, label: id, efforts: [] });
const everyFamily = [model("gpt-6-luna"), model("claude-haiku-5-5"), model("glm-5.3-flash")];
const field = (name: string, type = "string") => ({ name, type });

const validator = {
  kind: "role_template",
  version: 1,
  id: "validator",
  name: "Validator",
  instructions: "Validate the idea",
  model: { capability: "code-agent" },
  rights: ["read-repository"],
  report: [
    field("stance"),
    field("confidence", "number"),
    field("evidence"),
    field("assumptions"),
    field("summary"),
  ],
};
const writer = {
  ...validator,
  id: "writer",
  name: "Writer",
  model: {
    capability: "code-agent",
    preference: { kind: "different-provider", from: "validator" },
  },
  report: [field("notes")],
};
const validate = {
  kind: "parallel_validate",
  id: "validate",
  role: "validator",
  families: ["gpt", "claude", "glm"],
};
const signOff = { kind: "owner_approval", id: "sign-off", title: "Decide" };
const team = (steps: unknown[]) => ({
  kind: "team",
  version: 1,
  id: "council",
  name: "Council",
  steps,
});
const verdict = {
  stance: "support",
  confidence: 0.8,
  evidence: "E",
  assumptions: "A",
  summary: "Good",
};
const agrees: Answer = ({ provider }) => finished(provider, verdict);

describe("the models a team step may choose from", () => {
  const list = (refused: string[]) =>
    offeredModels(
      { providers: () => [{ id: "opencode", models: everyFamily }] },
      {
        list: () => [
          {
            id: "own",
            models: [
              { id: "sarvam-105b", name: "Sarvam", manual: false, toolCheck: null },
              {
                id: "sarvam-old",
                name: null,
                manual: false,
                toolCheck: {
                  result: "failed",
                  at: "2026-12-30T10:00:00.000Z",
                  message: "No tools",
                },
              },
            ],
          },
        ],
      },
      {
        refusal: ({ model }, capability) =>
          refused.includes(`${model}:${capability}`) ? "Not allowed" : null,
      },
    );

  it("are a connection's own, not those of the CLI it runs on", () => {
    expect(list([])("opencode", "own", "reasoning").map((m) => m.id)).toEqual(["sarvam-105b"]);
    expect(list([])("opencode", "gone", "reasoning")).toEqual([]);
  });

  it("leave out what the model profile refuses, for the role or for agents", () => {
    const refused = ["gpt-6-luna:reasoning", "glm-5.3-flash:code-agent"];
    expect(list(refused)("opencode", null, "reasoning").map((m) => m.id)).toEqual([
      "claude-haiku-5-5",
    ]);
  });
});

/** A team file's `parallel_validate` step, from the file to the owner's decision. */
describe("a team that validates with several model families at once", () => {
  let project: Awaited<ReturnType<typeof teamProject>>;
  beforeEach(async () => {
    project = await teamProject();
    project.write("validator", validator);
    project.write("council", team([validate, signOff]));
  });
  afterEach(() => project.close());

  it("runs one session per family and reaches the owner's decision", async () => {
    const { service, starts } = project.run(agrees, { opencode: everyFamily });
    const { id } = service.create(project.projectId, "council", "Judge the idea");
    await expect.poll(() => service.get(id).status, wait).toBe("awaiting_approval");
    expect(starts.map((s) => s.model)).toEqual(everyFamily.map((m) => m.id));
    expect(service.get(id).reports).toHaveLength(1);
    expect(service.get(id).reports[0]?.fields.consensus).toBe("aligned");
  });

  it("gives a validator its own earlier answer back to correct, and no one else's", async () => {
    const wrong = { ...verdict, confidence: "high" };
    const { service, starts } = project.run(
      ({ provider }, number) => finished(provider, number === 2 ? wrong : verdict),
      { opencode: everyFamily },
    );
    const { id } = service.create(project.projectId, "council", "Judge the idea");
    await expect.poll(() => service.get(id).status, wait).toBe("awaiting_approval");
    expect(starts).toHaveLength(4);
    const back = `"earlierAnswer":${JSON.stringify(wrong)}`;
    expect(starts.map(({ prompt }) => prompt.includes(back))).toEqual([false, false, false, true]);
    expect(starts[3]?.model).toBe(starts[1]?.model);
  });

  it("says that the step's role is missing instead of starting a run that can't go on", () => {
    project.write("council", team([{ ...validate, role: "nobody" }, signOff]));
    const { service } = project.run(agrees);
    expect(service.catalog(project.projectId).teams[0]?.unavailable).toContain('Role "nobody"');
  });

  it("saves nothing while its sessions work", async () => {
    const { service, starts } = project.run(() => ({ state: "started" }), {
      opencode: everyFamily,
    });
    service.create(project.projectId, "council", "Judge the idea");
    await expect.poll(() => starts.length, wait).toBe(3);
    await new Promise((done) => setTimeout(done, 200));
    const before = project.saved.length;
    await new Promise((done) => setTimeout(done, 1_000));
    expect(project.saved.length - before).toBe(0);
  });

  it("saves its wait for a model once", async () => {
    const { service } = project.run(agrees, { claude: [model("opus")] });
    const { id } = service.create(project.projectId, "council", "Judge the idea");
    await expect.poll(() => service.get(id).status, wait).toBe("waiting_model");
    await new Promise((done) => setTimeout(done, 200));
    const before = project.saved.length;
    await new Promise((done) => setTimeout(done, 1_000));
    expect(project.saved.length - before).toBe(0);
  });

  it("passes over a provider without the families, and waits when none has them", async () => {
    const { service, starts } = project.run(agrees, {
      claude: [model("opus")],
      opencode: everyFamily,
    });
    const { id } = service.create(project.projectId, "council", "Judge the idea");
    await expect.poll(() => service.get(id).status, wait).toBe("awaiting_approval");
    expect(new Set(starts.map((s) => s.provider))).toEqual(new Set(["opencode"]));
  });

  it("never passes one model off as several families when a provider lists none", async () => {
    const { service, starts } = project.run(agrees, { codex: [] });
    const { id } = service.create(project.projectId, "council", "Judge the idea");
    await expect.poll(() => service.get(id).status, wait).toBe("waiting_model");
    expect(service.get(id).reason).toBe("missing_distinct_families:gpt,claude,glm");
    expect(starts).toHaveLength(0);
  });

  it("gives each validator the rights the owner approved, while it works", async () => {
    project.write("validator", { ...validator, rights: ["read-repository", "use-web"] });
    const states = new Map<string, TeamModelObservation>();
    const { service, starts } = project.run(
      ({ sessionId }) => states.get(sessionId) ?? { state: "started" },
      { opencode: everyFamily },
    );
    const run = service.create(project.projectId, "council", "Judge the idea");
    expect(run.status).toBe("awaiting_approval");
    service.decide(run.id, { gateId: run.gateId ?? "", action: "approve" });
    await expect.poll(() => starts.length, wait).toBe(3);
    const session = (at: number) => ({
      ...sampleSession,
      id: starts[at]?.sessionId ?? "",
      projectId: project.projectId,
      scope: { projectId: project.projectId },
      team: starts[at]?.team,
      status: "running" as const,
    });
    expect([0, 1, 2].map((at) => service.permitsSession(session(at)))).toEqual([true, true, true]);
    expect(service.permitsSession({ ...session(0), id: "somebody-else" })).toBe(false);
    // Its work is done: the rights end with it.
    states.set(starts[0]?.sessionId ?? "", finished("opencode", verdict));
    project.server.services.store.append([
      { type: "team_run.updated", sessionId: null, payload: { run: service.get(run.id) } },
    ]);
    await expect.poll(() => service.get(run.id).parallel?.[0]?.status, wait).toBe("completed");
    expect(service.permitsSession(session(0))).toBe(false);
    expect(service.permitsSession(session(1))).toBe(true);
  });

  it("starts a validator again elsewhere when its model was refused, and only that one", async () => {
    const { service, starts } = project.run(
      (start, number) =>
        number === 2
          ? {
              state: "failed",
              counted: false,
              reason: "planning_model_limited",
              tryOtherModel: true,
            }
          : finished(start.provider, verdict),
      { opencode: everyFamily },
    );
    const { id } = service.create(project.projectId, "council", "Judge the idea");
    await expect.poll(() => service.get(id).status, wait).toBe("awaiting_approval");
    expect(starts.map((s) => s.model)).toEqual([
      "gpt-6-luna",
      "claude-haiku-5-5",
      "glm-5.3-flash",
      "claude-haiku-5-5",
    ]);
  });

  it("goes on with a session that started although its start failed", async () => {
    const { service, starts } = project.run(agrees, { opencode: everyFamily }, (number) =>
      number === 2 ? "after" : undefined,
    );
    const { id } = service.create(project.projectId, "council", "Judge the idea");
    await expect.poll(() => service.get(id).status, wait).toBe("awaiting_approval");
    expect(starts).toHaveLength(3);
  });

  it("waits for the owner when a validator can't start, and starts only that one again", async () => {
    const { service, starts } = project.run(agrees, { opencode: everyFamily }, (number) =>
      number === 2 ? "before" : undefined,
    );
    const { id } = service.create(project.projectId, "council", "Judge the idea");
    await expect.poll(() => service.get(id).status, wait).toBe("queued");
    expect(service.get(id).reason).toBe("parallel_validation_failed");
    service.resume(id);
    await expect.poll(() => service.get(id).status, wait).toBe("awaiting_approval");
    expect(starts.map((s) => s.model).slice(3)).toEqual(["claude-haiku-5-5"]);
  });

  it("keeps a later role off the providers that validated", async () => {
    project.write("writer", writer);
    project.write(
      "council",
      team([validate, { kind: "role", id: "write", role: "writer", inputs: ["validate"] }]),
    );
    const { service, starts } = project.run(
      (start) =>
        start.team.roleId === "writer"
          ? finished(start.provider, { notes: "N" })
          : finished(start.provider, verdict),
      { opencode: everyFamily, claude: [model("opus")] },
    );
    const { id } = service.create(project.projectId, "council", "Judge the idea");
    await expect.poll(() => service.get(id).status, wait).toBe("completed");
    expect(starts.at(-1)?.provider).toBe("claude");
  });
});

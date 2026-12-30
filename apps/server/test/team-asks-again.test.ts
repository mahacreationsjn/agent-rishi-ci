import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TeamModelObservation } from "../src/services/teams/planning-models";
import { finished, type RoleStart, teamProject } from "./support/team-project";

const wait = { timeout: 8_000, interval: 25 };
const role = (id: string, over: object = {}) => ({
  kind: "role_template",
  version: 1,
  id,
  name: id,
  instructions: "Check the facts",
  model: { capability: "code-agent" },
  rights: ["read-repository"],
  report: [
    id === "reviewer" ? { name: "accepted", type: "boolean" } : { name: "notes", type: "string" },
  ],
  ...over,
});
const team = (steps: unknown[]) => ({ kind: "team", version: 1, id: "t", name: "Team", steps });
const research = { kind: "role", id: "research", role: "researcher" };
const noJson: TeamModelObservation = {
  state: "failed",
  counted: true,
  reason: "invalid_planning_report",
};
const good = ({ provider, team: { roleId } }: RoleStart) =>
  finished(provider, roleId === "reviewer" ? { accepted: true } : { notes: "N" });
const long = { name: "notes", type: "string", maxChars: 10 };
const seen = { name: "seen", type: "evidence" };
const NOT_ACCEPTED = "An earlier answer to this step was not accepted:";

/** One answer in the wrong shape used to stop a team until the owner noticed. */
describe("a team role whose answer isn't the report it declares", () => {
  let project: Awaited<ReturnType<typeof teamProject>>;
  beforeEach(async () => {
    project = await teamProject();
    for (const id of ["researcher", "planner", "reviewer"]) project.write(id, role(id));
    project.write("t", team([research]));
  });
  afterEach(() => project.close());

  it("is asked again, and told what was wrong", async () => {
    const { service, starts } = project.run((start, number) =>
      number === 1 ? finished(start.provider, { notes: 4 }) : good(start),
    );
    const { id } = service.create(project.projectId, "t", "Look into it");
    await expect.poll(() => service.get(id).status, wait).toBe("completed");
    expect(starts).toHaveLength(2);
    expect(starts[0]?.prompt).not.toContain(NOT_ACCEPTED);
    expect(starts[1]?.prompt).toContain(NOT_ACCEPTED);
    expect(starts[1]?.prompt).toContain("expected string, received number");
    expect(starts[1]?.prompt).toContain("at notes");
    expect(service.get(id).reports).toHaveLength(1);
    expect(service.get(id).stepFailures).toBeUndefined();
  });

  it("gets its earlier answer back to correct, so that it needn't start over", async () => {
    project.write("researcher", role("researcher", { report: [long, seen] }));
    const answer = { notes: "x".repeat(12), seen: [{ claim: "C", ref: "a.ts:1" }] };
    const { service, starts } = project.run(({ provider }, number) =>
      finished(provider, number === 1 ? answer : { notes: "x", seen: [] }),
    );
    const { id } = service.create(project.projectId, "t", "Look into it");
    await expect.poll(() => service.get(id).status, wait).toBe("completed");
    const [first, second] = starts.map(({ prompt }) => prompt);
    expect(first).toContain('"notes" may have at most 10 characters');
    expect(first).not.toContain("earlierAnswer");
    expect(second).toContain("notes has 12 characters, and may have 10");
    expect(second).toContain("Correct that answer");
    expect(second).toContain("open again");
    expect(second).toContain(`"earlierAnswer":${JSON.stringify(answer)}`);
    // Kept only until the step is done.
    expect(JSON.stringify(service.get(id))).not.toContain("x".repeat(12));
  });

  it("isn't given back an answer too long to be worth it, nor one that isn't there", async () => {
    project.write("researcher", role("researcher", { report: [long] }));
    const { service, starts } = project.run(({ provider }, number) =>
      number === 1
        ? finished(provider, { notes: "y".repeat(50_000) })
        : number === 2
          ? noJson
          : finished(provider, { notes: "x" }),
    );
    const { id } = service.create(project.projectId, "t", "Look into it");
    await expect.poll(() => service.get(id).status, wait).toBe("completed");
    expect(starts).toHaveLength(3);
    for (const { prompt } of starts) expect(prompt).not.toMatch(/earlierAnswer|Correct that/);
    expect(starts[1]?.prompt).toContain("notes has 50000 characters, and may have 10");
  });

  it("is asked again when its answer held no JSON", async () => {
    const { service, starts } = project.run((start, number) => (number < 3 ? noJson : good(start)));
    const { id } = service.create(project.projectId, "t", "Look into it");
    await expect.poll(() => service.get(id).status, wait).toBe("completed");
    expect(starts).toHaveLength(3);
    expect(starts[2]?.prompt).toContain("was not one JSON object of the schema");
  });

  it("waits for the owner after three wrong answers, and starts afresh when resumed", async () => {
    let right = false;
    const { service, starts } = project.run((start) => (right ? good(start) : noJson));
    const { id } = service.create(project.projectId, "t", "Look into it");
    await expect.poll(() => service.get(id).status, wait).toBe("queued");
    expect(service.get(id)).toMatchObject({ reason: "invalid_report", active: null });
    await new Promise((done) => setTimeout(done, 500));
    expect(starts).toHaveLength(3);
    right = true;
    service.resume(id);
    await expect.poll(() => service.get(id).status, wait).toBe("completed");
    expect(starts).toHaveLength(4);
    expect(starts[3]?.prompt).not.toContain(NOT_ACCEPTED);
  });

  it("starts afresh when resumed after its second try couldn't start", async () => {
    const { service, starts } = project.run(
      () => noJson,
      { codex: [] },
      (number) => (number === 2 ? "before" : undefined),
    );
    const { id } = service.create(project.projectId, "t", "Look into it");
    await expect.poll(() => service.get(id).reason, wait).toBe("start_refused");
    service.resume(id);
    await expect.poll(() => service.get(id).reason, wait).toBe("invalid_report");
    expect(starts).toHaveLength(5);
    expect(starts[2]?.prompt).not.toContain(NOT_ACCEPTED);
  });

  it("carries its count through a restart", async () => {
    const first = project.run((_start, number) => (number === 1 ? noJson : { state: "started" }));
    const { id } = first.service.create(project.projectId, "t", "Look into it");
    await expect.poll(() => first.starts.length, wait).toBe(2);
    await first.service.stop();
    const second = project.run(() => noJson);
    await expect.poll(() => second.service.get(id).status, wait).toBe("queued");
    // The one under way was lost with the restart and starts over; then its last try.
    expect(second.starts).toHaveLength(2);
  });

  it("spends no review round on a review nobody gave", async () => {
    project.write(
      "t",
      team([
        {
          kind: "review_loop",
          id: "review",
          planner: "planner",
          reviewer: "reviewer",
          maxRounds: 1,
          approveField: "accepted",
        },
      ]),
    );
    const { service, starts } = project.run(
      (start, number) =>
        number === 2 ? finished(start.provider, { accepted: "yes" }) : good(start),
      { codex: [], claude: [] },
    );
    const { id } = service.create(project.projectId, "t", "Plan it");
    await expect.poll(() => service.get(id).status, wait).toBe("completed");
    expect(starts.map((s) => s.team.roleId)).toEqual(["planner", "reviewer", "reviewer"]);
  });

  it("isn't asked again by itself when its work would be done twice", async () => {
    for (const right of ["write-code", "use-browser"]) {
      const { store, projects } = project.server.services;
      const payload = { project: { ...projects.get(project.projectId), isGitRepo: true } };
      store.append([{ type: "project.updated", sessionId: null, payload }]);
      project.write("researcher", role("researcher", { rights: [right] }));
      const { service, starts } = project.run(() => noJson);
      const run = service.create(project.projectId, "t", "Change it");
      service.decide(run.id, { gateId: run.gateId ?? "", action: "approve" });
      await expect.poll(() => service.get(run.id).status, wait).toBe("queued");
      expect(service.get(run.id).reason).toBe("invalid_report");
      expect(starts, right).toHaveLength(1);
      await service.stop();
    }
  });

  it("isn't started again after its session was stopped", async () => {
    const { service, starts } = project.run(() => ({
      state: "failed",
      counted: true,
      reason: "planning_session_interrupted",
    }));
    const { id } = service.create(project.projectId, "t", "Look into it");
    await expect.poll(() => service.get(id).status, wait).toBe("queued");
    expect(service.get(id).reason).toBe("planning_session_interrupted");
    expect(starts).toHaveLength(1);
  });

  describe("among several that validate at once", () => {
    const families = ["gpt", "claude", "glm"];
    const models = ["gpt-6-luna", "claude-haiku-5-5", "glm-5.3-flash"].map((id) => ({
      id,
      label: id,
      efforts: [],
    }));
    beforeEach(() => {
      project.write(
        "t",
        team([{ kind: "parallel_validate", id: "v", role: "researcher", families }]),
      );
    });

    it("is the only one asked again, while the others work on", async () => {
      let othersDone = false;
      const { service, starts } = project.run(
        (start, number) => {
          if (number === 2) return finished(start.provider, { notes: 4 });
          if (number === 4 || othersDone) return good(start);
          return { state: "started" };
        },
        { opencode: models },
      );
      const { id } = service.create(project.projectId, "t", "Judge it");
      await expect.poll(() => service.get(id).parallel?.[1]?.status, wait).toBe("completed");
      expect(starts.map((s) => s.model)).toEqual([...models.map((m) => m.id), "claude-haiku-5-5"]);
      expect(starts[3]?.prompt).toContain("expected string, received number");
      for (const at of [0, 1, 2]) expect(starts[at]?.prompt).not.toContain(NOT_ACCEPTED);
      expect(service.get(id).status).toBe("running");
      othersDone = true;
      project.server.services.store.append([
        { type: "team_run.updated", sessionId: null, payload: { run: service.get(id) } },
      ]);
      await expect.poll(() => service.get(id).status, wait).toBe("completed");
      expect(starts).toHaveLength(4);
    });

    it("isn't started over while another one waits for a model", async () => {
      let offered = models;
      const { service, starts } = project.run(
        (start, number) => {
          if (start.model === "glm-5.3-flash") return noJson;
          // Its model is refused, and nothing else offers its family until later.
          if (number === 1) {
            offered = models.slice(1);
            return { state: "failed", counted: false, reason: "limited", tryOtherModel: true };
          }
          return good(start);
        },
        {
          get opencode() {
            return offered;
          },
        },
      );
      const { id } = service.create(project.projectId, "t", "Judge it");
      const glm = () => starts.filter((s) => s.model === "glm-5.3-flash").length;
      await expect.poll(() => service.get(id).status, wait).toBe("waiting_model");
      offered = models;
      const look = () =>
        project.server.services.store.append([
          { type: "team_run.updated", sessionId: null, payload: { run: service.get(id) } },
        ]);
      look();
      await expect.poll(() => service.get(id).status, wait).toBe("queued");
      for (let i = 0; i < 5; i++) {
        look();
        await new Promise((done) => setTimeout(done, 60));
      }
      expect(glm()).toBe(3);
      expect(service.get(id).reason).toBe("parallel_validation_failed");
    });

    it("isn't started over when another one's budget hold ends", async () => {
      let held = true;
      const { service, starts } = project.run(
        (start) => {
          if (start.model === "glm-5.3-flash") return noJson;
          if (start.model === "gpt-6-luna" && held) return { state: "held" };
          return good(start);
        },
        { opencode: models },
      );
      const { id } = service.create(project.projectId, "t", "Judge it");
      await expect.poll(() => service.get(id).parallel?.[2]?.status, wait).toBe("failed");
      expect(service.get(id).status).toBe("waiting_budget");
      held = false;
      project.server.services.store.append([
        { type: "team_run.updated", sessionId: null, payload: { run: service.get(id) } },
      ]);
      await expect.poll(() => service.get(id).status, wait).toBe("queued");
      expect(starts).toHaveLength(5);
    });

    it("stops the run after three wrong answers and keeps the others' reports", async () => {
      const { service, starts } = project.run(
        (start) => (start.model === "glm-5.3-flash" ? noJson : good(start)),
        { opencode: models },
      );
      const { id } = service.create(project.projectId, "t", "Judge it");
      await expect.poll(() => service.get(id).status, wait).toBe("queued");
      expect(service.get(id).reason).toBe("parallel_validation_failed");
      expect(starts.filter((s) => s.model === "glm-5.3-flash")).toHaveLength(3);
      expect(starts).toHaveLength(5);
      expect(service.get(id).parallel?.map((s) => s.status)).toEqual([
        "completed",
        "completed",
        "failed",
      ]);
      service.resume(id);
      await expect.poll(() => starts.length, wait).toBe(8);
      await expect.poll(() => service.get(id).status, wait).toBe("queued");
    });
  });
});

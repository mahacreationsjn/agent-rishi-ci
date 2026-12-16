import type { FactoryItem } from "@agent-rishi/contracts";
import { agentEventToNewEvent, ReviewVerdict } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

/** "Run the project's checks" (§10.1): the builder's frozen checks must pass before a merge. */
describe("the project's checks before a factory merge", () => {
  let env: FactoryEnv;
  afterEach(() => env?.close());

  const tick = () => env.factory.tick(env.project.id);
  const item = (id: string) => env.factory.data.item(id) as FactoryItem;
  const security = (id: string) => item(id).checks.find((c) => c.name === "security");
  const setting = (tuning: { projectChecks: boolean; auditCommand?: string }) =>
    env.factory.setMode(env.project.id, {
      mode: "software_factory",
      limits: { ...env.project.factoryLimits, autoMerge: true },
      tuning,
    } as Parameters<FactoryEnv["factory"]["setMode"]>[1]);

  /** A feature whose PR is in verification, built by a session with two frozen checks. */
  async function verifying(commands = ["pnpm typecheck", "pnpm test"]) {
    const created = env.factory.data.createItem({
      projectId: env.project.id,
      workKey: "issue:3",
      title: "Add a counter",
      summary: "Users want to count things",
      source: "discovery",
      stage: "backlog",
      type: "feature",
      investigation: {
        kind: "analysis",
        outcome: "implement",
        summary: "Missing",
        details: "A counter",
        testPath: null,
        at: new Date().toISOString(),
      },
      score: 0.5,
      acceptanceCriteria: ["Counter increments"],
      issue: { number: 3, url: "https://github.com/acme/app/issues/3", title: "Add a counter" },
    });
    await tick();
    const builder = item(created.id).builderSessionId as string;
    env.repo.update(builder, (s) => ({
      ...s,
      checks: commands.length
        ? { commands: commands.map((command) => ({ command })), untilPass: false, maxRounds: 3 }
        : null,
    }));
    const pr = env.gh.openPr({
      sessionId: builder,
      title: created.title,
      files: ["src/counter.ts", "test/counter.test.ts"],
      checks: "success",
    });
    await env.setStatus(builder, "idle");
    await tick();
    return { id: created.id, pr, builder };
  }
  const approve = (id: string) =>
    env.factory.submitReview(
      env.repo.get(item(id).reviewerSessionId as string),
      ReviewVerdict.parse({
        verdict: "approve",
        summary: "Meets the criteria",
        criteria: [{ criterion: "Counter increments", met: true }],
        vision: { aligned: true },
        tests: { adequate: true },
        security: { concerns: [] },
      }),
    );

  it("holds the merge until every check passed, without holding the loop", async () => {
    env = createFactoryEnv();
    setting({ projectChecks: true });
    let pass = () => {};
    env.onCheck = (command) =>
      command === "pnpm test"
        ? new Promise((resolve) => {
            pass = () => resolve({});
          })
        : Promise.resolve({});
    const { id, builder } = await verifying();
    // The tick came back while `pnpm test` still runs.
    approve(id);
    await tick();
    expect(env.checked).toEqual([
      { sessionId: builder, command: "pnpm typecheck" },
      { sessionId: builder, command: "pnpm test" },
    ]);
    expect(security(id)?.state).toBe("pending");
    expect(item(id).stage).toBe("verifying");

    pass();
    await new Promise((r) => setTimeout(r, 0));
    await tick();
    expect(security(id)).toMatchObject({
      state: "pass",
      detail: expect.stringMatching(/2 project checks passed/),
    });
    expect(item(id).stage).toBe("watching");
    expect(env.checked).toHaveLength(2);
  });

  it("sends a failing check back to the builder with its output", async () => {
    env = createFactoryEnv();
    setting({ projectChecks: true });
    env.onCheck = async () => ({ status: "failed", exitCode: 2, output: "src/counter.ts: boom" });
    const { id, builder } = await verifying();
    await new Promise((r) => setTimeout(r, 0));
    approve(id);
    await tick();
    const message = env.messages.filter((m) => m.sessionId === builder).at(-1)?.text ?? "";
    expect(message).toContain("`pnpm typecheck` failed (exit 2): src/counter.ts: boom");
    // The first failure decides: the rest didn't run.
    expect(env.checked).toHaveLength(1);
  });

  it("drops a result when the builder worked on while the checks ran", async () => {
    env = createFactoryEnv();
    setting({ projectChecks: true });
    let finish = () => {};
    env.onCheck = () =>
      new Promise((resolve) => {
        finish = () => resolve({ status: "failed", exitCode: 1 });
      });
    const { id, builder } = await verifying(["pnpm test"]);
    const threadId = env.repo.get(builder).rootThreadId ?? "t-root";
    env.store.append([
      agentEventToNewEvent(builder, { type: "thread.started", thread: { id: threadId } }),
      agentEventToNewEvent(builder, { type: "turn.started", threadId, turnId: "later" }),
      agentEventToNewEvent(builder, { type: "turn.completed", threadId, turnId: "later" }),
    ]);
    finish();
    await new Promise((r) => setTimeout(r, 0));
    env.onCheck = async () => ({});
    await tick();
    await tick();
    expect(env.checked).toHaveLength(2);
    expect(security(id)?.state).not.toBe("fail");
  });

  it("tries again after a check that couldn't run", async () => {
    env = createFactoryEnv();
    setting({ projectChecks: true });
    let attempt = 0;
    env.onCheck = async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("The runner is not connected");
      return {};
    };
    const { id } = await verifying(["pnpm test"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(security(id)?.state).toBe("pending");
    await tick();
    await new Promise((r) => setTimeout(r, 0));
    expect(env.checked).toHaveLength(2);
    approve(id);
    await tick();
    expect(item(id).stage).toBe("watching");
  });

  it("runs none when the switch is off or the project has none", async () => {
    env = createFactoryEnv();
    setting({ projectChecks: false });
    const off = await verifying();
    expect(env.checked).toEqual([]);
    expect(security(off.id)?.detail).not.toMatch(/Audit/);
    env.close();

    env = createFactoryEnv();
    setting({ projectChecks: true });
    const none = await verifying([]);
    approve(none.id);
    await tick();
    expect(env.checked).toEqual([]);
    expect(item(none.id).stage).toBe("watching");
  });
});

import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { restingState } from "../src/services/factory/controls";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

let env: FactoryEnv;
const { item, tick, enable, backlogItem, verifying, review, failed } = factorySteps(() => env);
afterEach(() => env.close());

const stopNow = () => env.factory.setKillSwitch(env.project.id, true);

describe("Stop now while a tick runs", () => {
  /** A PR whose every check passed, ready to merge on the next tick. */
  async function ready() {
    env = createFactoryEnv();
    await enable();
    const work = await verifying();
    review(work.id);
    return work;
  }

  it("lets the tick merge nothing more", async () => {
    const { pr } = await ready();
    const read = env.gh.mainSince.bind(env.gh);
    env.gh.mainSince = async (...args) => {
      // The owner presses it while GitHub answers the question right before the merge.
      await stopNow();
      return read(...args);
    };
    const loop = await tick();
    expect(env.gh.merges).toEqual([]);
    expect(loop.state).toBe("stopped");
    expect(pr.ref.state).toBe("open");
  });

  it("lets the tick start no agent", async () => {
    env = createFactoryEnv();
    await enable();
    backlogItem();
    env.model = async () => null;
    const open = env.gh.openIssues.bind(env.gh);
    env.gh.openIssues = (id) => {
      void stopNow();
      return open(id);
    };
    await tick();
    expect(env.starts).toEqual([]);
  });

  it("holds the same for automatic merging turned off, and for a verdict taken back", async () => {
    const { id } = await ready();
    const read = env.gh.mainSince.bind(env.gh);
    let change = () => {
      env.updateProject({ factoryLimits: { ...env.project.factoryLimits, autoMerge: false } });
    };
    env.gh.mainSince = async (...args) => {
      change();
      return read(...args);
    };
    await tick();
    expect(env.gh.merges).toEqual([]);
    env.updateProject({ factoryLimits: { ...env.project.factoryLimits, autoMerge: true } });
    change = () => {
      env.factory.data.updateItem(id, (i) => ({
        ...i,
        review: i.review && { ...i.review, verdict: "reject" },
      }));
    };
    await tick();
    expect(env.gh.merges).toEqual([]);
  });

  it("says which sessions didn't stop, and tries them again", async () => {
    env = createFactoryEnv();
    await enable();
    const { id } = backlogItem();
    await tick();
    const builder = item(id).builderSessionId as string;
    const stop = vi.spyOn(env.sessions, "stop").mockRejectedValueOnce(new Error("no answer"));
    const res = await stopNow();
    expect(res).toMatchObject({ stoppedSessions: [], notStopped: [builder] });
    expect(stop).toHaveBeenCalledWith(builder);
    await tick();
    expect(stop).toHaveBeenCalledTimes(2);
    expect(env.repo.get(builder).status).toBe("stopped");
  });

  it("keeps a pause that was there before the stop", async () => {
    env = createFactoryEnv();
    await enable();
    const loop = env.factory.data.loopOrNew(env.project.id, env.now());
    env.factory.data.saveLoop({ ...loop, state: "paused", pausedReason: "3 failures in a row" });
    await stopNow();
    await env.factory.setKillSwitch(env.project.id, false);
    const after = env.factory.data.loop(env.project.id);
    expect(after).toMatchObject({ state: "paused", pausedReason: "3 failures in a row" });
    expect(restingState({ ...loop, pausedReason: null })).toBe("idle");
  });
});

describe("a pull request opened just before the work is stopped", () => {
  /** A builder that opened its PR in a turn that is still running. */
  async function opened(opts?: Parameters<typeof createFactoryEnv>[0]) {
    env = createFactoryEnv(opts);
    await enable();
    const { id } = backlogItem();
    await tick();
    const builder = item(id).builderSessionId as string;
    const pr = env.gh.openPr({
      sessionId: builder,
      title: item(id).title,
      files: ["src/counter.ts", "test/counter.test.ts"],
      checks: "success",
    });
    expect(item(id)).toMatchObject({ stage: "building", pr: null });
    return { id, builder, number: pr.ref.number };
  }

  it("is kept by Stop now: it goes on to its review, and nothing is built again", async () => {
    const { id, builder, number } = await opened();
    await stopNow();
    expect(item(id)).toMatchObject({ stage: "verifying", pr: { number } });
    await env.factory.setKillSwitch(env.project.id, false);
    await tick();
    expect(item(id)).toMatchObject({ stage: "verifying", builderSessionId: builder });
    expect(item(id).reviewerSessionId).not.toBeNull();
    expect(env.starts).toHaveLength(2);
  });

  it("is kept when the item reaches its cap: a retry reviews it", async () => {
    const { id, builder, number } = await opened({ limits: { itemBudget: { tokens: 1_000 } } });
    env.spendOn(builder, 0, { tokens: 1_500, costSource: "unpriced" });
    await tick();
    expect(env.stopped).toContain(builder);
    await tick();
    expect(item(id)).toMatchObject({ stage: "failed", failureKind: "stuck", pr: { number } });
    expect(env.starts).toHaveLength(1);
    env.factory.retry(env.project.id, id);
    await tick();
    expect(item(id)).toMatchObject({ stage: "verifying", pr: { number } });
    expect(env.starts).toHaveLength(2);
  });

  it("is found by a retry of work that stopped before it was recorded", async () => {
    const { id, number } = await opened();
    failed(id);
    env.factory.data.updateItem(id, (i) => ({ ...i, pr: null }));
    env.factory.retry(env.project.id, id);
    expect(item(id)).toMatchObject({ stage: "verifying", pr: { number } });
  });
});

describe("right before a merge", () => {
  it("looks at CI and the branch it merges into again", async () => {
    env = createFactoryEnv();
    await enable();
    const { id, pr } = await verifying();
    review(id);
    const details = env.gh.prDetails.bind(env.gh);
    let reads = 0;
    env.gh.prDetails = async (...args) => {
      const now = await details(...args);
      // The verify step reads it green; a late check is red by the time it would merge.
      return ++reads > 1 ? { ...now, checks: "failure" as const } : now;
    };
    await tick();
    expect(env.gh.merges).toEqual([]);
    env.gh.prDetails = details;
    pr.baseBranch = "release";
    await tick();
    expect(env.gh.merges).toEqual([]);
    expect(item(id).stage).toBe("escalated");
  });

  it.each([
    ["GitHub didn't list every file", { changedFiles: 3001 }, /lists only 2 of its 3001 files/],
    ["a bullet of the vision names nothing", {}, /names no path or topic/],
  ])("asks a person when %s", async (_name, patch, why) => {
    env = createFactoryEnv();
    await enable();
    const { id, pr } = await verifying();
    if (!("changedFiles" in patch)) {
      const file = join(env.project.path, env.project.visionPath);
      writeFileSync(file, "## Protected areas\n- Whatever our customers would notice first\n");
    }
    Object.assign(pr, patch);
    review(id);
    await tick();
    expect(item(id).stage).toBe("escalated");
    expect(item(id).checks.find((c) => c.name === "protected_paths")?.detail).toMatch(why);
  });

  it("waits while what the vision protects can't be read, and never reads it through a link", async () => {
    env = createFactoryEnv();
    await enable();
    const { id } = await verifying();
    review(id);
    const folder = join(env.project.path, ".agent-rishi");
    const elsewhere = join(env.project.path, "elsewhere");
    rmSync(folder, { recursive: true });
    symlinkSync(elsewhere, folder, "junction");
    await tick();
    expect(env.gh.merges).toEqual([]);
    expect(item(id).note).toMatch(/what the vision protects can't be read .*link/);
  });
});

it("wakes no builder for a reverted item over its cap", async () => {
  env = createFactoryEnv({ limits: { itemBudget: { usd: 1 } } });
  await enable();
  const { id, builder } = await verifying();
  env.spendOn(builder, 5);
  failed(id);
  env.factory.data.updateItem(id, (i) => ({
    ...i,
    stage: "reverted",
    nudges: { ...i.nudges, after_revert_due: new Date().toISOString() },
  }));
  const before = env.messages.length;
  await tick();
  expect(env.messages.length).toBe(before);
  expect(item(id)).toMatchObject({ stage: "failed", failureKind: "stuck" });
});

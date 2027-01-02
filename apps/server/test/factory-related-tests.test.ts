import type { FactoryItem } from "@agent-rishi/contracts";
import { agentEventToNewEvent, ReviewVerdict } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { RELATED_TESTS_NOTE } from "../src/services/factory/prompts";
import { clearRelatedTestsCache, parseFailingTests } from "../src/services/factory/related-tests";
import type { RelatedTestsPort } from "../src/services/sessions/run-related-tests";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

/** Server-driven related tests (#221): discovery, exact head commit, limits, CI fallback. */
describe("factory related tests (#221)", () => {
  let env: FactoryEnv;
  afterEach(() => {
    clearRelatedTestsCache();
    env?.close();
  });

  const tick = () => env.factory.tick(env.project.id);
  const item = (id: string) => env.factory.data.item(id) as FactoryItem;
  const related = (id: string) => item(id).checks.find((c) => c.name === "related_tests");
  const flush = () => new Promise((r) => setTimeout(r, 10));

  function configure(
    port: RelatedTestsPort,
    tuning: {
      relatedTests?: boolean;
      relatedTestsLimit?: number;
      requireCi?: boolean;
      projectChecks?: boolean;
    } = {},
  ) {
    env.relatedTests = port;
    // Recreate factory service so `ctx.relatedTests` picks up the port.
    env.restart();
    return env.factory.setMode(env.project.id, {
      mode: "software_factory",
      limits: { ...env.project.factoryLimits, autoMerge: true },
      tuning,
    } as Parameters<FactoryEnv["factory"]["setMode"]>[1]);
  }

  async function verifying(
    opts: {
      files?: string[];
      renamedFrom?: string[];
      checks?: "success" | "failure" | "none";
      failedChecks?: string[];
      commands?: string[];
      headSha?: string;
    } = {},
  ) {
    const created = env.factory.data.createItem({
      projectId: env.project.id,
      workKey: "issue:221",
      title: "Add a helper",
      summary: "Need a helper",
      source: "discovery",
      stage: "backlog",
      type: "feature",
      investigation: {
        kind: "analysis",
        outcome: "implement",
        summary: "Missing",
        details: "Add helper",
        testPath: null,
        at: new Date().toISOString(),
      },
      score: 0.5,
      acceptanceCriteria: ["Helper works"],
      issue: { number: 221, url: "https://github.com/acme/app/issues/221", title: "Add a helper" },
    });
    await tick();
    const builder = item(created.id).builderSessionId as string;
    if (opts.commands?.length) {
      const cmds = opts.commands;
      env.repo.update(builder, (s) => ({
        ...s,
        checks: {
          commands: cmds.map((command) => ({ command })),
          untilPass: false,
          maxRounds: 3,
        },
      }));
    }
    const pr = env.gh.openPr({
      sessionId: builder,
      title: created.title,
      files: opts.files ?? ["src/helper.ts", "test/helper.test.ts"],
      checks: opts.checks ?? "success",
      ...(opts.headSha ? { headSha: opts.headSha } : {}),
    });
    if (opts.renamedFrom) pr.renamedFrom = opts.renamedFrom;
    if (opts.failedChecks) pr.failedChecks = opts.failedChecks;
    await env.setStatus(builder, "idle");
    await tick();
    return { id: created.id, pr, builder };
  }

  const approve = (id: string) =>
    env.factory.submitReview(
      env.repo.get(item(id).reviewerSessionId as string),
      ReviewVerdict.parse({
        verdict: "approve",
        summary: "Looks good",
        criteria: [{ criterion: "Helper works", met: true }],
        vision: { aligned: true },
        tests: { adequate: true },
        security: { concerns: [] },
      }),
    );

  const okDiscover = (files: string[], runner: "vitest" | "jest" | null = "vitest") => ({
    runner,
    files,
    total: files.length,
    truncated: false,
    timedOut: false,
    cancelled: false,
    durationMs: 20,
  });

  const okRun = (exitCode = 0, output = "", timedOut = false) => ({
    exitCode,
    timedOut,
    cancelled: false,
    durationMs: 30,
    output,
    truncated: false,
  });

  it("passes when related tests pass and includes the one-sentence brief note", async () => {
    env = createFactoryEnv();
    const calls: string[] = [];
    await configure({
      discover: async (_s, changed) => {
        calls.push(`discover:${changed.join(",")}`);
        return okDiscover(["test/helper.test.ts", "apps/server/test/uses-helper.test.ts"]);
      },
      run: async (_s, runner, files) => {
        calls.push(`run:${runner}:${files.join(",")}`);
        return okRun(0, "2 passed");
      },
    });
    const { id, builder } = await verifying();
    expect(env.starts[0]?.input?.text).toContain(RELATED_TESTS_NOTE);
    await flush();
    approve(id);
    await tick();
    expect(calls).toEqual([
      "discover:src/helper.ts,test/helper.test.ts",
      "run:vitest:test/helper.test.ts,apps/server/test/uses-helper.test.ts",
    ]);
    expect(related(id)).toMatchObject({
      state: "pass",
      detail: "2 related test files passed",
    });
    expect(item(id).stage).toBe("watching");
    expect(builder).toBeTruthy();
  });

  it("fails with failing test names and sends a revise round listing related test files", async () => {
    env = createFactoryEnv();
    await configure({
      discover: async () =>
        okDiscover(["apps/server/test/waiting-view.test.ts", "test/helper.test.ts"]),
      run: async () =>
        okRun(
          1,
          "FAIL apps/server/test/waiting-view.test.ts\n× renders waiting view\nAssertionError: expected 1 to be 2",
        ),
    });
    const { id, builder } = await verifying();
    await flush();
    approve(id);
    await tick();
    expect(related(id)?.state).toBe("fail");
    expect(related(id)?.detail).toContain("apps/server/test/waiting-view.test.ts");
    const msg = env.messages.filter((m) => m.sessionId === builder).at(-1)?.text ?? "";
    expect(msg).toContain("related_tests:");
    expect(msg).toContain("Failing related tests: apps/server/test/waiting-view.test.ts");
    expect(msg).toContain("Related test files (2):");
    expect(msg).toContain("apps/server/test/waiting-view.test.ts");
    expect(item(id).stage).toBe("building");
    expect(item(id).attempts).toBe(1);
  });

  it("leaves >limit related tests to CI when CI exists", async () => {
    env = createFactoryEnv();
    let ran = false;
    const many = Array.from({ length: 201 }, (_, i) => `test/t${i}.test.ts`);
    await configure({
      discover: async () => okDiscover(many),
      run: async () => {
        ran = true;
        return okRun(0);
      },
    });
    const { id } = await verifying({ checks: "success" });
    await flush();
    approve(id);
    await tick();
    expect(ran).toBe(false);
    expect(related(id)).toMatchObject({
      state: "skipped",
      detail: "201 related test files: left to CI",
    });
    expect(item(id).stage).toBe("watching");
  });

  it("runs >limit related tests locally when the repository has no CI", async () => {
    env = createFactoryEnv();
    let ranCount = 0;
    const many = Array.from({ length: 201 }, (_, i) => `test/t${i}.test.ts`);
    await configure(
      {
        discover: async () => okDiscover(many),
        run: async (_s, _r, files) => {
          ranCount = files.length;
          return okRun(0);
        },
      },
      { requireCi: false },
    );
    const { id } = await verifying({ checks: "none" });
    await flush();
    approve(id);
    await tick();
    expect(ranCount).toBe(201);
    expect(related(id)).toMatchObject({
      state: "pass",
      detail: "201 related test files passed",
    });
    expect(item(id).stage).toBe("watching");
  });

  it("omits related_tests when no supported runner is detected", async () => {
    env = createFactoryEnv();
    await configure({
      discover: async () => okDiscover([], null),
      run: async () => okRun(0),
    });
    const { id } = await verifying();
    await flush();
    approve(id);
    await tick();
    expect(related(id)).toBeUndefined();
    expect(item(id).stage).toBe("watching");
  });

  it("defers to CI when discovery hangs past 2 minutes or fails", async () => {
    env = createFactoryEnv();
    await configure({
      discover: async () => ({
        runner: "vitest",
        files: [],
        total: 0,
        truncated: false,
        timedOut: true,
        cancelled: false,
        durationMs: 120_000,
      }),
      run: async () => okRun(0),
    });
    const timed = await verifying({ checks: "success" });
    await flush();
    approve(timed.id);
    await tick();
    expect(related(timed.id)).toMatchObject({
      state: "skipped",
      detail: "Finding related tests took longer than 2 minutes: left to CI",
    });
    env.close();

    clearRelatedTestsCache();
    env = createFactoryEnv();
    await configure({
      discover: async () => ({
        runner: "jest",
        files: [],
        total: 0,
        truncated: false,
        timedOut: false,
        cancelled: false,
        durationMs: 500,
        error: "SyntaxError in jest.config.js",
      }),
      run: async () => okRun(0),
    });
    const crashed = await verifying({ checks: "success" });
    await flush();
    approve(crashed.id);
    await tick();
    expect(related(crashed.id)?.state).toBe("skipped");
    expect(related(crashed.id)?.detail).toContain("left to CI");
    env.close();

    clearRelatedTestsCache();
    env = createFactoryEnv();
    await configure(
      {
        discover: async () => ({
          runner: "vitest",
          files: [],
          total: 0,
          truncated: false,
          timedOut: true,
          cancelled: false,
          durationMs: 120_000,
        }),
        run: async () => okRun(0),
      },
      { requireCi: false },
    );
    const noCiTimed = await verifying({ checks: "none" });
    await flush();
    approve(noCiTimed.id);
    await tick();
    expect(related(noCiTimed.id)).toMatchObject({
      state: "fail",
      detail: "Finding related tests timed out after 2 minutes",
    });
  });

  it("treats an environment error without CI as infrastructure, not a revise round", async () => {
    env = createFactoryEnv();
    await configure(
      {
        discover: async () => okDiscover(["test/helper.test.ts"]),
        run: async () => okRun(1, "Error: Cannot find module 'vitest'"),
      },
      { requireCi: false },
    );
    const { id } = await verifying({ checks: "none" });
    await flush();
    approve(id);
    await tick();
    expect(item(id).stage).toBe("failed");
    expect(item(id).failureKind).toBe("infrastructure");
    expect(item(id).attempts).toBe(0);
  });

  it("passes deleted files and old paths of renamed files to discovery", async () => {
    env = createFactoryEnv();
    let seen: string[] = [];
    await configure({
      discover: async (_s, changed) => {
        seen = changed;
        return okDiscover(["test/helper.test.ts"]);
      },
      run: async () => okRun(0),
    });
    await verifying({
      files: ["src/new-name.ts", "src/deleted.ts"],
      renamedFrom: ["src/old-name.ts"],
    });
    await flush();
    expect(seen).toEqual(["src/new-name.ts", "src/deleted.ts", "src/old-name.ts"]);
  });

  it("leaves it to CI when the worktree is at another commit or has uncommitted changes", async () => {
    env = createFactoryEnv();
    let ran = false;
    await configure({
      discover: async () => okDiscover(["test/helper.test.ts"]),
      run: async () => {
        ran = true;
        return okRun(0);
      },
    });
    env.worktree = { head: "deadbeef0000", changed: [] };
    const { id, pr } = await verifying();
    await flush();
    await tick();
    expect(ran).toBe(false);
    expect(related(id)?.state).toBe("skipped");
    expect(item(id).attempts).toBe(0);
    expect(related(id)?.detail).toContain("deadbee");
    expect(related(id)?.detail).toContain((pr.headSha ?? "").slice(0, 7));
    env.close();

    clearRelatedTestsCache();
    env = createFactoryEnv();
    await configure({
      discover: async () => okDiscover(["test/helper.test.ts"]),
      run: async () => {
        ran = true;
        return okRun(0);
      },
    });
    env.worktree = { changed: ["src/uncommitted.ts"] };
    const dirty = await verifying();
    await flush();
    await tick();
    expect(ran).toBe(false);
    expect(related(dirty.id)?.state).toBe("skipped");
    expect(related(dirty.id)?.detail).toContain("src/uncommitted.ts");
  });

  it("fails on uncommitted changes when no CI can judge the commit", async () => {
    env = createFactoryEnv();
    await configure(
      { discover: async () => okDiscover(["test/helper.test.ts"]), run: async () => okRun(0) },
      { requireCi: false },
    );
    env.worktree = { changed: ["src/uncommitted.ts"] };
    const { id } = await verifying({ checks: "none" });
    await flush();
    await tick();
    expect(related(id)?.state).toBe("fail");
    expect(related(id)?.detail).toContain("src/uncommitted.ts");
  });

  it("leaves a run that takes too long to CI", async () => {
    env = createFactoryEnv();
    await configure({
      discover: async () => okDiscover(["test/helper.test.ts"]),
      run: async () => okRun(1, "", true),
    });
    const { id } = await verifying();
    await flush();
    await tick();
    expect(related(id)).toMatchObject({
      state: "skipped",
      detail: "1 related test file timed out: left to CI",
    });
    expect(item(id).attempts).toBe(0);
  });

  it("counts a failing test as one, whatever else the output mentions", async () => {
    env = createFactoryEnv();
    await configure({
      discover: async () => okDiscover(["test/helper.test.ts"]),
      run: async () =>
        okRun(
          1,
          "warn: no config file (ENOENT), using defaults\n FAIL  test/helper.test.ts > works\nAssertionError: expected 1 to be 2",
        ),
    });
    const { id } = await verifying();
    await flush();
    await tick();
    expect(related(id)?.state).toBe("fail");
    expect(item(id)).toMatchObject({ stage: "building", attempts: 1 });
  });

  it("names failing files behind the project names Vitest prints in a workspace", () => {
    const output = [
      " FAIL   @agent-rishi/server  test/waiting-view.test.ts > Why is this waiting?",
      " FAIL  [unit] test/a.test.ts > works",
      " FAIL  test/b.test.ts > works",
    ].join("\n");
    expect(parseFailingTests("vitest", output)).toEqual([
      "test/waiting-view.test.ts",
      "test/a.test.ts",
      "test/b.test.ts",
    ]);
  });

  it("discards stale results when the builder runs another turn mid-run", async () => {
    env = createFactoryEnv();
    let finish = () => {};
    await configure({
      discover: async () => okDiscover(["test/helper.test.ts"]),
      run: async () =>
        new Promise((resolve) => {
          finish = () => resolve(okRun(1, "FAIL test/helper.test.ts"));
        }),
    });
    const { id, builder } = await verifying();
    await flush();
    const threadId = env.repo.get(builder).rootThreadId ?? "t-root";
    env.store.append([
      agentEventToNewEvent(builder, { type: "thread.started", thread: { id: threadId } }),
      agentEventToNewEvent(builder, { type: "turn.started", threadId, turnId: "later" }),
      agentEventToNewEvent(builder, { type: "turn.completed", threadId, turnId: "later" }),
    ]);
    finish();
    await flush();
    expect(related(id)?.state).toBe("pending");
  });

  it("serializes projectChecks and related tests per builder session", async () => {
    env = createFactoryEnv();
    const events: string[] = [];
    let releaseCheck = () => {};
    env.onCheck = () => {
      events.push("check:start");
      return new Promise((resolve) => {
        releaseCheck = () => {
          events.push("check:end");
          resolve({});
        };
      });
    };
    await configure(
      {
        discover: async () => {
          events.push("related:discover");
          return okDiscover(["test/helper.test.ts"]);
        },
        run: async () => {
          events.push("related:run");
          return okRun(0);
        },
      },
      { projectChecks: true },
    );
    await verifying({ commands: ["pnpm typecheck"] });
    await flush();
    expect(events).toEqual(["check:start"]);
    releaseCheck();
    await flush();
    await flush();
    expect(events).toEqual(["check:start", "check:end", "related:discover", "related:run"]);
  });

  it("does not start a revise round when red CI is inherited from the default branch", async () => {
    env = createFactoryEnv();
    env.gh.main = { sha: "main999", checks: "failure", failed: ["test"] };
    await configure({
      discover: async () => okDiscover(["test/helper.test.ts"]),
      run: async () => okRun(1, "FAIL test/helper.test.ts\n× fails on main too"),
    });
    const { id, pr } = await verifying({ checks: "failure", failedChecks: ["test"] });
    await flush();
    approve(id);
    await tick();
    expect(related(id)?.state).toBe("skipped");
    expect(item(id).stage).toBe("verifying");
    expect(item(id).attempts).toBe(0);

    // The default branch is repaired and merged in: nothing of the old result holds the PR up.
    Object.assign(env.gh.main, { sha: "mainfix0001", checks: "success", failed: [] });
    await tick();
    expect(env.gh.updates.map((u) => u.number)).toEqual([pr.ref.number]);
    Object.assign(pr, { checks: "success", failedChecks: [] });
    await tick();
    expect(env.gh.merges.map((m) => m.number)).toEqual([pr.ref.number]);
  });

  it("skips discovery and omits the brief note when relatedTests is off", async () => {
    env = createFactoryEnv();
    let called = false;
    await configure(
      {
        discover: async () => {
          called = true;
          return okDiscover(["test/helper.test.ts"]);
        },
        run: async () => okRun(0),
      },
      { relatedTests: false },
    );
    const { id } = await verifying();
    expect(env.starts[0]?.input?.text).not.toContain(RELATED_TESTS_NOTE);
    await flush();
    approve(id);
    await tick();
    expect(called).toBe(false);
    expect(related(id)).toBeUndefined();
    expect(item(id).stage).toBe("watching");
  });
});

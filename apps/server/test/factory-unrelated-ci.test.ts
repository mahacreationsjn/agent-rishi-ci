import { FactoryItem } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { ToolRegistry } from "../src/mcp/registry";
import { factoryReportUnrelatedCi } from "../src/mcp/tools/factory/builder";
import type { AppServices } from "../src/services/container";
import { reviewerPrompt } from "../src/services/factory/prompts";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

/**
 * Tests for issue #224: unrelated CI failures reported via `factory_report_unrelated_ci`.
 */

let env: FactoryEnv;
afterEach(() => env?.close());
const { item, tick, enable, backlogItem, review } = factorySteps(() => env);

const ACTIONS_FAIL_URL = "https://github.com/acme/app/actions/runs/555/job/777";

const REPORT = {
  failingTest: "apps/runner git for-each-ref",
  localCheck: "pnpm --filter @agent-rishi/runner test worktree.test.ts (6/6 passed)",
  reason: "Only touched packages/providers; Windows exit 0xC0000142 launching git",
};

const reviseMessages = (id: string) =>
  env.messages.filter(
    (m) => m.sessionId === item(id).builderSessionId && /checks for your pull request/.test(m.text),
  );

function openFailingPr(
  builder: string,
  opts?: {
    url?: string | null;
    check?: string;
    failingTests?: string[];
    error?: string | null;
  },
) {
  const pr = env.gh.openPr({
    sessionId: builder,
    title: "Fix provider parsing",
    files: ["packages/providers/src/index.ts", "packages/providers/test/index.test.ts"],
    checks: "failure",
  });
  const check = opts?.check ?? "ci/windows";
  pr.failedChecks = [check];
  pr.failedCheckDetails = [
    {
      check,
      job: opts?.url === null ? null : "windows-test",
      url: opts?.url === undefined ? ACTIONS_FAIL_URL : opts.url,
      conclusion: "failure",
      failingTests: opts?.failingTests ?? ["git for-each-ref"],
      error: opts?.error ?? "exit 3221225794",
      excerpt: "git for-each-ref failed (3221225794): no output",
      logError: null,
    },
  ];
  return pr;
}

describe("unrelated CI failures (#224)", () => {
  it("reruns failed Actions jobs once, refunds the round, records flake with reason, shows reviewer, and merges", async () => {
    env = createFactoryEnv({ limits: { maxConcurrentSessions: 4 } });
    enable();
    const created = backlogItem("Fix provider parsing", 2241);
    await tick();
    const builder = item(created.id).builderSessionId as string;
    const pr = openFailingPr(builder);
    await env.setStatus(builder, "idle");

    // Initial failing CI triggers revise round 1 (with instructions for the structured tool).
    await tick();
    await tick();
    expect(item(created.id).stage).toBe("building");
    expect(item(created.id).attempts).toBe(1);
    expect(item(created.id).ciRevise?.headSha).toBe(pr.headSha);
    expect(reviseMessages(created.id)[0]?.text).toContain("factory_report_unrelated_ci");

    // Builder reports the failure as unrelated with structured evidence via the MCP tool.
    const registry = new ToolRegistry([factoryReportUnrelatedCi], {
      factory: env.factory,
      sessionRepo: env.repo,
    } as unknown as AppServices);
    expect(
      registry.list("agent", { projectId: env.project.id, sessionId: builder }).map((t) => t.name),
    ).toEqual(["factory_report_unrelated_ci"]);
    const toolResult = await registry.call("factory_report_unrelated_ci", REPORT, {
      projectId: env.project.id,
      sessionId: builder,
      role: "agent",
      caller: "mcp",
      signal: new AbortController().signal,
    });
    expect(toolResult.isError).toBe(false);
    expect(item(created.id).stage).toBe("verifying");
    expect(item(created.id).attempts).toBe(0);
    expect(item(created.id).ciRevise).toBeNull();
    expect(item(created.id).unrelatedCiReruns?.[pr.headSha as string]?.status).toBe(
      "pending_rerun",
    );
    expect(() => FactoryItem.parse(item(created.id))).not.toThrow();

    // Tick calls GitHub rerun-failed-jobs once and waits with `ci` pending (never pass).
    await tick();
    expect(env.gh.rerunRequests).toEqual([555]);
    expect(item(created.id).unrelatedCiReruns?.[pr.headSha as string]?.status).toBe("running");
    expect(item(created.id).checks.find((c) => c.name === "ci")?.state).toBe("pending");
    expect(item(created.id).note).toMatch(/Waiting for rerun/i);

    // GitHub transitions to pending, then green.
    pr.checks = "pending";
    await tick();
    expect(item(created.id).unrelatedCiReruns?.[pr.headSha as string]?.sawPending).toBe(true);
    expect(item(created.id).checks.find((c) => c.name === "ci")?.state).toBe("pending");

    pr.checks = "success";
    pr.failedChecks = [];
    pr.failedCheckDetails = [];
    await tick();
    expect(item(created.id).unrelatedCiReruns?.[pr.headSha as string]?.status).toBe("passed");
    expect(item(created.id).ciFlakyFailures?.[pr.headSha as string]).toContain("git for-each-ref");
    expect(item(created.id).ciFlakyFailures?.[pr.headSha as string]).toContain(REPORT.reason);
    expect(item(created.id).attempts).toBe(0);

    // Reviewer brief sees the builder's unrelated-CI report as input data.
    const prompt = reviewerPrompt(item(created.id), "vision", null, null, true);
    expect(prompt).toContain("<unrelated_ci>");
    expect(prompt).toContain(REPORT.failingTest);
    expect(prompt).toContain(REPORT.reason);
    expect(prompt).toContain("passed on rerun");

    // Once reviewed and approved, the PR merges; the flake is recorded once, not per tick.
    const flake = item(created.id).ciFlakyFailures?.[pr.headSha as string];
    expect(item(created.id).note).toContain("recorded as flaky");
    await tick();
    expect(item(created.id).ciFlakyFailures?.[pr.headSha as string]).toBe(flake);
    if (item(created.id).reviewerSessionId) review(created.id);
    await tick();
    expect(item(created.id).stage).toBe("watching");
    expect(env.gh.rerunRequests).toEqual([555]);
  });

  it("counts a second failure on the same head (even a different test) with both failures in the prompt and refuses a third run", async () => {
    env = createFactoryEnv({ limits: { maxConcurrentSessions: 4 } });
    enable();
    const created = backlogItem("Fix flaky parser", 2242);
    await tick();
    const builder = item(created.id).builderSessionId as string;
    const pr = openFailingPr(builder);
    await env.setStatus(builder, "idle");
    await tick();
    await tick();

    env.factory.reportUnrelatedCi(env.repo.get(builder), REPORT);
    await tick();
    expect(env.gh.rerunRequests).toEqual([555]);

    // Rerun starts, then fails on a different test.
    pr.checks = "pending";
    await tick();
    pr.checks = "failure";
    pr.failedChecks = ["ci/linux"];
    pr.failedCheckDetails = [
      {
        check: "ci/linux",
        job: "unit",
        url: "https://github.com/acme/app/actions/runs/556/job/888",
        conclusion: "failure",
        failingTests: ["parses nested tokens"],
        error: "AssertionError: expected 1 to be 2",
        excerpt: "× parses nested tokens",
        logError: null,
      },
    ];
    await tick();

    // Counted revise round 1 starts with both failures in the prompt.
    expect(item(created.id).stage).toBe("building");
    expect(item(created.id).attempts).toBe(1);
    expect(item(created.id).unrelatedCiReruns?.[pr.headSha as string]?.status).toBe("failed_again");
    const lastPrompt = reviseMessages(created.id).at(-1)?.text ?? "";
    expect(lastPrompt).toContain("Second CI failure on the same head");
    expect(lastPrompt).toContain("git for-each-ref");
    expect(lastPrompt).toContain(REPORT.reason);
    expect(lastPrompt).toContain("parses nested tokens");
    expect(lastPrompt).not.toContain("call `factory_report_unrelated_ci`");

    // Trying to claim unrelated CI again on the same head is refused (no third run).
    expect(() => env.factory.reportUnrelatedCi(env.repo.get(builder), REPORT)).toThrow(
      /already used/i,
    );
    expect(env.gh.rerunRequests).toEqual([555]);
  });

  it("never re-judges the same CI run when a revise round ends with an unchanged head and no answer", async () => {
    env = createFactoryEnv({ limits: { maxConcurrentSessions: 4 } });
    enable();
    const created = backlogItem("Fix timeout", 2243);
    await tick();
    const builder = item(created.id).builderSessionId as string;
    openFailingPr(builder);
    await env.setStatus(builder, "idle");
    await tick();
    await tick();
    expect(item(created.id).attempts).toBe(1);
    expect(reviseMessages(created.id)).toHaveLength(1);

    // Builder replies in free text only (no new commit, no tool call).
    await env.setStatus(builder, "idle");
    await tick();

    // Stays in building (does NOT jump back to verifying to re-read the same CI run).
    // Sends counted revise round 2 asking for a fix or the structured tool answer.
    expect(item(created.id).stage).toBe("building");
    expect(item(created.id).attempts).toBe(2);
    expect(env.gh.rerunRequests).toEqual([]);
    const secondPrompt = reviseMessages(created.id).at(-1)?.text ?? "";
    expect(secondPrompt).toContain("Nothing changed on head");
    expect(secondPrompt).toContain("factory_report_unrelated_ci");

    // Builder again ends with no new commit and no tool call -> fails cleanly (no extra round).
    await env.setStatus(builder, "idle");
    await tick();
    expect(item(created.id).stage).toBe("failed");
    expect(item(created.id).attempts).toBe(2);
    expect(item(created.id).reason).toMatch(/did not change/i);
  });

  it("handles real fixes with a new head commit as before and gives the new head a fresh allowance", async () => {
    env = createFactoryEnv({ limits: { maxConcurrentSessions: 4 } });
    enable();
    const created = backlogItem("Fix bug with new head", 2244);
    await tick();
    const builder = item(created.id).builderSessionId as string;
    const pr = openFailingPr(builder);
    await env.setStatus(builder, "idle");
    await tick();
    await tick();
    expect(item(created.id).attempts).toBe(1);

    // Builder pushes a real fix (new head SHA).
    pr.headSha = "head-fixed-2";
    pr.checks = "failure";
    pr.failedCheckDetails = [
      {
        check: "ci/windows",
        job: "windows-test",
        url: "https://github.com/acme/app/actions/runs/600/job/1",
        conclusion: "failure",
        failingTests: ["git for-each-ref"],
        error: "exit 3221225794",
        excerpt: "git for-each-ref failed",
        logError: null,
      },
    ];
    await env.setStatus(builder, "idle");
    // Same tick moves back to verifying, clears ciRevise, and judges the new head commit.
    await tick();
    expect(item(created.id).attempts).toBe(2);
    expect(item(created.id).ciRevise?.headSha).toBe("head-fixed-2");
    const res = env.factory.reportUnrelatedCi(env.repo.get(builder), REPORT);
    expect(res.recorded).toBe(true);
    expect(item(created.id).attempts).toBe(1);
    await tick();
    expect(env.gh.rerunRequests).toEqual([600]);
  });

  it("records refusal reason and continues the usual revise flow when GitHub refuses the rerun", async () => {
    env = createFactoryEnv({ limits: { maxConcurrentSessions: 4 } });
    enable();
    const created = backlogItem("Refused rerun", 2245);
    await tick();
    const builder = item(created.id).builderSessionId as string;
    const pr = openFailingPr(builder);
    env.gh.rerunError = new Error("403 Forbidden: Resource not accessible by integration");
    await env.setStatus(builder, "idle");
    await tick();
    await tick();

    env.factory.reportUnrelatedCi(env.repo.get(builder), REPORT);
    await tick();
    expect(env.gh.rerunRequests).toEqual([555]);
    const rerun = item(created.id).unrelatedCiReruns?.[pr.headSha as string];
    expect(rerun?.status).toBe("refused");
    expect(rerun?.refusedReason).toContain("403 Forbidden");
    expect(item(created.id).stage).toBe("building");
    expect(item(created.id).attempts).toBe(1);
    expect(item(created.id).note).toContain("403 Forbidden");
    expect(reviseMessages(created.id).at(-1)?.text).toContain("403 Forbidden");
  });

  it("never triggers a second rerun after a server restart between answer and result", async () => {
    env = createFactoryEnv({ limits: { maxConcurrentSessions: 4 } });
    enable();
    const created = backlogItem("Restart mid-rerun", 2246);
    await tick();
    const builder = item(created.id).builderSessionId as string;
    const pr = openFailingPr(builder);
    await env.setStatus(builder, "idle");
    await tick();
    await tick();

    env.factory.reportUnrelatedCi(env.repo.get(builder), REPORT);
    await tick();
    expect(env.gh.rerunRequests).toEqual([555]);

    // 1. Restart right after the rerun was started (`running`).
    const sha = pr.headSha as string;
    const restarted = env.restart();
    await restarted.tick(env.project.id);
    expect(env.gh.rerunRequests).toEqual([555]);
    expect(restarted.item(env.project.id, created.id).unrelatedCiReruns?.[sha]?.status).toBe(
      "running",
    );

    // 2. Restart when `status: "requesting"` was persisted before the POST returned.
    const before = restarted.item(env.project.id, created.id);
    const existingRerun = before.unrelatedCiReruns?.[sha];
    expect(existingRerun).toBeDefined();
    if (existingRerun) {
      env.store.append([
        {
          type: "factory.item.updated",
          sessionId: null,
          payload: {
            item: {
              ...before,
              unrelatedCiReruns: {
                [sha]: {
                  ...existingRerun,
                  status: "requesting" as const,
                },
              },
            },
          },
        },
      ]);
    }
    const restartedAgain = env.restart();
    await restartedAgain.tick(env.project.id);
    expect(env.gh.rerunRequests).toEqual([555]);
    expect(restartedAgain.item(env.project.id, created.id).unrelatedCiReruns?.[sha]?.status).toBe(
      "running",
    );

    // 3. When CI finally turns green after the restart, it records the flake and moves on.
    pr.checks = "success";
    pr.failedChecks = [];
    pr.failedCheckDetails = [];
    await restartedAgain.tick(env.project.id);
    expect(restartedAgain.item(env.project.id, created.id).unrelatedCiReruns?.[sha]?.status).toBe(
      "passed",
    );
    expect(restartedAgain.item(env.project.id, created.id).ciFlakyFailures?.[sha]).toContain(
      REPORT.reason,
    );
    expect(env.gh.rerunRequests).toEqual([555]);
  });

  it("falls back to ci-kick for non-GitHub Actions statuses and never loops on a second failure", async () => {
    env = createFactoryEnv({ limits: { maxConcurrentSessions: 4 } });
    enable();
    const created = backlogItem("External CI status", 2247);
    await tick();
    const builder = item(created.id).builderSessionId as string;
    const pr = openFailingPr(builder, {
      check: "ci/buildkite",
      url: "https://buildkite.com/acme/app/builds/99",
    });
    await env.setStatus(builder, "idle");
    await tick();
    await tick();

    env.factory.reportUnrelatedCi(env.repo.get(builder), REPORT);
    await env.setStatus(builder, "idle");
    await tick();
    // Never calls GitHub Actions rerun-failed-jobs for a non-Actions URL.
    expect(env.gh.rerunRequests).toEqual([]);
    expect(item(created.id).unrelatedCiReruns?.[pr.headSha as string]?.method).toBe("ci_kick");
    expect(item(created.id).nudges[`ci_kicked_${pr.headSha}`]).toBeTruthy();

    // Builder pushes the empty commit (new head) and CI fails again.
    pr.headSha = "head-kick-2";
    pr.checks = "failure";
    await env.setStatus(builder, "idle");
    await tick();

    // Fallback record propagated to new head -> second failure starts a counted round, no loop.
    expect(item(created.id).unrelatedCiReruns?.["head-kick-2"]?.status).toBe("failed_again");
    expect(item(created.id).stage).toBe("building");
    expect(item(created.id).attempts).toBe(1);
    expect(() => env.factory.reportUnrelatedCi(env.repo.get(builder), REPORT)).toThrow(
      /already used/i,
    );
    expect(env.gh.rerunRequests).toEqual([]);
  });

  it("counts the round when the fallback re-trigger never makes a new head within the CI grace period", async () => {
    env = createFactoryEnv({ limits: { maxConcurrentSessions: 4 } });
    enable();
    const created = backlogItem("Kick never pushed", 2249);
    await tick();
    const builder = item(created.id).builderSessionId as string;
    const pr = openFailingPr(builder, { check: "ci/buildkite", url: null });
    await env.setStatus(builder, "idle");
    await tick();
    await tick();

    env.factory.reportUnrelatedCi(env.repo.get(builder), REPORT);
    await env.setStatus(builder, "idle");
    await tick();
    expect(item(created.id).nudges[`ci_kicked_${pr.headSha}`]).toBeTruthy();
    await env.setStatus(builder, "idle");
    await tick();
    // Within the grace period the same red run is not judged again.
    expect(item(created.id).stage).toBe("verifying");
    expect(item(created.id).attempts).toBe(0);

    env.clock.offsetMs += 2 * 60_000;
    await tick();
    expect(item(created.id).unrelatedCiReruns?.[pr.headSha as string]?.status).toBe("failed_again");
    expect(item(created.id).stage).toBe("building");
    expect(item(created.id).attempts).toBe(1);
    expect(env.gh.rerunRequests).toEqual([]);
  });

  it("doesn't wait for ever when CI never starts on the fallback's new head", async () => {
    env = createFactoryEnv({ limits: { maxConcurrentSessions: 4 } });
    enable();
    const created = backlogItem("Kick without CI", 2250);
    await tick();
    const builder = item(created.id).builderSessionId as string;
    const pr = openFailingPr(builder, { check: "ci/buildkite", url: null });
    await env.setStatus(builder, "idle");
    await tick();
    await tick();
    env.factory.reportUnrelatedCi(env.repo.get(builder), REPORT);
    await env.setStatus(builder, "idle");
    await tick();

    Object.assign(pr, { headSha: "head-kick-3", checks: "none", failedChecks: [] });
    pr.failedCheckDetails = [];
    await env.setStatus(builder, "idle");
    await tick();
    expect(item(created.id).checks.find((c) => c.name === "ci")?.state).toBe("pending");

    // From here it is judged as any head whose CI never started.
    env.clock.offsetMs += 2 * 60_000;
    await tick();
    expect(item(created.id).checks.find((c) => c.name === "ci")).toMatchObject({ state: "fail" });
    expect(item(created.id).failureKind).toBe("infrastructure");
  });

  it("refuses refund when non-CI checks also failed in the revise round", async () => {
    env = createFactoryEnv({ limits: { maxConcurrentSessions: 4 } });
    enable();
    const created = backlogItem("Multiple failures", 2248);
    await tick();
    const builder = item(created.id).builderSessionId as string;
    openFailingPr(builder, { url: ACTIONS_FAIL_URL });
    env.gh.prs.forEach((p) => {
      p.body = "No test results section here";
    });
    await env.setStatus(builder, "idle");
    await tick();
    await tick();

    expect(item(created.id).ciRevise?.ciOnly).toBe(false);
    expect(() => env.factory.reportUnrelatedCi(env.repo.get(builder), REPORT)).toThrow(
      /Other checks besides CI/i,
    );
    expect(item(created.id).attempts).toBe(1);
    expect(env.gh.rerunRequests).toEqual([]);
  });
});

import {
  FactoryLimits,
  FactoryTuning,
  factoryNeed,
  type ReviewVerdict,
} from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateChecks } from "../src/services/factory/checks";
import { escalatedInboxId, readyInboxId } from "../src/services/factory/merge";
import { ESCALATED_HEAD_PREFIX } from "../src/services/factory/outcomes";
import { OWNED_RECHECK_MS } from "../src/services/factory/owned";
import { judgmentFiles } from "../src/services/factory/policy";
import { stuckDecisionId } from "../src/services/factory/stuck";
import { READY_RECHECK_MS } from "../src/services/factory/verify";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

/**
 * Issue #220: the factory asks a person to merge only after CI and the review have passed.
 * Protected-area PRs go through the same CI, review, and revise-round loop as any other PR,
 * and a new head after the question (escalated or ready-to-merge) withdraws it until green again.
 */

let env: FactoryEnv;
afterEach(() => env?.close());
const { item, tick, enable, backlogItem, review, later } = factorySteps(() => env);

const approve: ReviewVerdict = {
  verdict: "approve",
  summary: "Looks good",
  criteria: [{ criterion: "works", met: true }],
  vision: { aligned: true },
  tests: { adequate: true },
  security: { concerns: [] },
  lessons: [],
};

function makePr(overrides: Record<string, unknown> = {}) {
  return {
    ref: { number: 7, url: "https://github.com/acme/app/pull/7", state: "open" as const },
    title: "Update auth",
    body: "Fixes #3\n\n## Test results\n- passed",
    headSha: "aaa1111bbbbbbb",
    headBranch: "agent-rishi/auth",
    baseBranch: "main",
    checks: "success" as const,
    failedChecks: [] as string[],
    mergeable: "mergeable" as const,
    additions: 10,
    deletions: 2,
    files: ["src/auth/login.ts", "test/login.test.ts"],
    diffKey: "diff-1",
    ...overrides,
  };
}

function evalWith(opts: {
  pr?: ReturnType<typeof makePr>;
  review?: ReviewVerdict | null;
  approvedHead?: string | null;
  tuning?: Partial<FactoryTuning>;
}) {
  return evaluateChecks({
    pr: opts.pr ?? makePr(),
    issueTitle: "Update auth",
    review: opts.review === undefined ? approve : opts.review,
    approvedHead: opts.approvedHead === undefined ? "aaa1111bbbbbbb" : opts.approvedHead,
    reviewer: "codex",
    type: "feature",
    evidence: true,
    testOutput: true,
    audit: null,
    auditConfigured: false,
    ciTimedOut: true,
    limits: FactoryLimits.parse({
      maxConcurrentSessions: 2,
      maxMergesPerDay: 3,
      dailyBudget: { usd: 5 },
      pauseAfterConsecutiveFailures: 3,
      protectedPaths: ["src/auth/**"],
      allowDeploys: true,
    }),
    tuning: FactoryTuning.parse(opts.tuning ?? {}),
    largeChange: null,
    areas: { globs: ["src/auth/**"], topics: [] },
    base: "main",
    now: new Date().toISOString(),
  });
}

describe("evaluateChecks precedence (#220)", () => {
  it("returns pending when CI or review is pending even if protected_paths escalates", () => {
    const r = evalWith({ pr: makePr({ checks: "pending" }), review: null });
    expect(r.outcome).toBe("pending");
    expect(r.checks.find((c) => c.name === "protected_paths")).toMatchObject({
      state: "fail",
      escalate: true,
    });
  });

  it("returns fail when CI fails or review requests changes even if protected_paths escalates", () => {
    const red = evalWith({ pr: makePr({ checks: "failure", failedChecks: ["test"] }) });
    expect(red.outcome).toBe("fail");

    const changes = evalWith({
      review: { ...approve, verdict: "request_changes", summary: "Fix edge case" },
    });
    expect(changes.outcome).toBe("fail");
  });

  it("returns escalate only once every non-escalate check passes or is skipped", () => {
    expect(evalWith({}).outcome).toBe("escalate");
    const noCi = evalWith({
      pr: makePr({ checks: "none" }),
      tuning: { requireCi: false },
    });
    expect(noCi.checks.find((c) => c.name === "ci")?.state).toBe("skipped");
    expect(noCi.outcome).toBe("escalate");
  });
});

describe("judgmentFiles (#220)", () => {
  it("matches CI files, Agent Rishi judgment config, and factory review/check modules", () => {
    expect(
      judgmentFiles([
        ".github/workflows/ci.yml",
        ".github/actions/check/action.yml",
        "apps/server/src/services/factory/checks.ts",
        "apps/server/src/services/factory/reviewer.ts",
        "src/counter.ts",
      ]),
    ).toEqual([
      ".github/workflows/ci.yml",
      ".github/actions/check/action.yml",
      "apps/server/src/services/factory/checks.ts",
      "apps/server/src/services/factory/reviewer.ts",
    ]);
    expect(judgmentFiles(["docs/guide.md", "src/counter.ts"])).toEqual([]);
    expect(judgmentFiles(["docs/CUSTOM-VISION.md"], "docs/CUSTOM-VISION.md")).toEqual([
      "docs/CUSTOM-VISION.md",
    ]);
  });
});

describe("green-first escalation lifecycle (#220)", () => {
  async function openProtectedPr(
    files: string[],
    opts: {
      checks?: "pending" | "success" | "failure" | "none";
      mode?: "software_factory" | "dark_factory";
      autoMerge?: boolean;
      tuning?: Partial<FactoryTuning>;
      headSha?: string;
      diffKey?: string;
    } = {},
  ) {
    env = createFactoryEnv();
    await enable(opts.mode ?? "software_factory", {
      autoMerge: opts.autoMerge ?? true,
      tuning: opts.tuning,
    });
    const created = backlogItem();
    await tick();
    const builder = item(created.id).builderSessionId as string;
    const pr = env.gh.openPr({
      sessionId: builder,
      title: created.title,
      files,
      checks: opts.checks ?? "pending",
    });
    if (opts.headSha) pr.headSha = opts.headSha;
    if (opts.diffKey) pr.diffKey = opts.diffKey;
    await env.setStatus(builder, "idle");
    return { id: created.id, builder, pr };
  }

  it("waits for CI and review with no needs-you inbox item, then escalates with what was checked", async () => {
    const { id, pr } = await openProtectedPr(["src/auth/login.ts", "test/login.test.ts"], {
      checks: "pending",
      headSha: "11122223334444",
    });
    await tick();
    const waiting = item(id);
    expect(waiting.stage).toBe("verifying");
    expect(waiting.note).toMatch(/Waiting for .*CI.* before asking a person to merge/);
    expect(env.inbox.find(escalatedInboxId(id))).toBeUndefined();
    expect(factoryNeed(waiting, { now: env.now().getTime(), ownsOpenPr: true })).toBeNull();

    // CI turns green, still waiting for review.
    pr.checks = "success";
    await tick();
    expect(item(id).stage).toBe("verifying");
    expect(item(id).note).toMatch(/Waiting for review.* before asking a person to merge/);
    expect(env.inbox.find(escalatedInboxId(id))).toBeUndefined();

    // Review approves: now escalate with CI commit, review verdict/reviewer, and protected paths.
    review(id);
    await tick();
    const escalated = item(id);
    expect(escalated.stage).toBe("escalated");
    expect(escalated.nudges[`${ESCALATED_HEAD_PREFIX}11122223334444`]).toBeDefined();
    expect(env.gh.merges).toEqual([]);
    const inbox = env.inbox.find(escalatedInboxId(id));
    expect(inbox?.status).toBe("open");
    expect(inbox?.body).toContain("src/auth/login.ts");
    expect(inbox?.body).toContain("CI passed on 1112222");
    expect(inbox?.body).toMatch(/Review: approve by \S+/);
  });

  it("repairs red CI on a protected PR in a revise round without asking to revert protected paths", async () => {
    const { id, builder, pr } = await openProtectedPr(["src/auth/login.ts", "test/login.test.ts"], {
      checks: "failure",
      tuning: { maxFixAttempts: 2 },
    });
    pr.failedChecks = ["unit-tests"];
    await tick();
    await tick();

    const revising = item(id);
    expect(revising.stage).toBe("building");
    expect(revising.attempts).toBe(1);
    expect(revising.note).toBe("Revise round 1: ci");
    expect(env.inbox.find(escalatedInboxId(id))).toBeUndefined();
    const fixMsg = env.messages.at(-1)?.text ?? "";
    expect(fixMsg).toContain("unit-tests");
    expect(fixMsg).not.toContain("protected_paths");

    // Builder fixes CI on a new head; review approves; escalates without merging.
    pr.headSha = "22233334445555";
    pr.checks = "success";
    pr.failedChecks = [];
    await env.setStatus(builder, "idle");
    await tick();
    expect(item(id).stage).toBe("verifying");
    review(id);
    await tick();
    expect(item(id).stage).toBe("escalated");
    expect(env.gh.merges).toEqual([]);
  });

  it("sends request_changes back to the builder and fails as needing help when revise rounds run out", async () => {
    const { id, builder, pr } = await openProtectedPr(["src/auth/login.ts", "test/login.test.ts"], {
      checks: "success",
      tuning: { maxFixAttempts: 1 },
    });
    await tick();
    review(id, { ...approve, verdict: "request_changes", summary: "Handle empty password" });
    await tick();
    expect(item(id)).toMatchObject({ stage: "building", attempts: 1 });
    expect(env.inbox.find(escalatedInboxId(id))).toBeUndefined();
    expect(env.messages.at(-1)?.text).toContain("Handle empty password");
    expect(env.messages.at(-1)?.text).not.toContain("protected_paths");

    // Builder pushes a new commit; review requests changes again; rounds exhausted -> failed, not escalated.
    pr.headSha = "33344445556666";
    pr.diffKey = "diff-2";
    await env.setStatus(builder, "idle");
    await tick();
    review(id, { ...approve, verdict: "request_changes", summary: "Still broken" });
    await tick();

    const stopped = item(id);
    expect(stopped.stage).toBe("failed");
    expect(stopped.reason).toContain("Still broken");
    expect(stopped.reason).toContain("protected areas");
    expect(env.inbox.find(escalatedInboxId(id))).toBeUndefined();
    expect(env.inbox.find(`inbox:factory-failure:${id}`)?.status).toBe("open");
    expect(env.gh.merges).toEqual([]);
  });

  it("withdraws the escalation on a new head with new commits and re-asks only once green again", async () => {
    const { id, pr } = await openProtectedPr(["src/auth/login.ts", "test/login.test.ts"], {
      checks: "success",
      headSha: "aaa11110000001",
      diffKey: "diff-a",
    });
    await tick();
    review(id);
    await tick();
    expect(item(id).stage).toBe("escalated");
    expect(env.inbox.find(escalatedInboxId(id))?.status).toBe("open");

    // New commits pushed after escalation.
    pr.headSha = "bbb22220000002";
    pr.diffKey = "diff-b";
    pr.checks = "pending";
    later(OWNED_RECHECK_MS + 1000);
    await tick();

    expect(item(id).stage).toBe("verifying");
    expect(item(id).note).toMatch(/withdrawn/i);
    expect(item(id).nudges[`${ESCALATED_HEAD_PREFIX}aaa11110000001`]).toBeUndefined();
    expect(env.inbox.find(escalatedInboxId(id))?.status).toBe("resolved");
    expect(env.gh.comments.at(-1)?.body).toMatch(
      /Withdrew the earlier Agent Rishi request to merge/,
    );

    // Verify pass sees new commits -> re-review owed; still verifying even when CI turns green.
    pr.checks = "success";
    await tick();
    expect(item(id).stage).toBe("verifying");
    expect(env.inbox.find(escalatedInboxId(id))?.status).toBe("resolved");

    // Reviewer approves the new head -> escalates again with new SHA.
    review(id);
    await tick();
    expect(item(id).stage).toBe("escalated");
    const inbox = env.inbox.find(escalatedInboxId(id));
    expect(inbox?.status).toBe("open");
    expect(inbox?.body).toContain("CI passed on bbb2222");
    expect(env.gh.merges).toEqual([]);
  });

  it("withdraws on a same-diff branch update and re-asks after CI passes without forcing a new review", async () => {
    const { id, pr } = await openProtectedPr(["src/auth/login.ts", "test/login.test.ts"], {
      checks: "success",
      headSha: "aaa11110000001",
      diffKey: "same-diff-key",
    });
    await tick();
    review(id);
    await tick();
    expect(item(id).stage).toBe("escalated");

    // Branch updated with identical diff.
    pr.headSha = "ccc33330000003";
    pr.diffKey = "same-diff-key";
    pr.checks = "pending";
    later(OWNED_RECHECK_MS + 1000);
    await tick();
    expect(item(id).stage).toBe("verifying");
    expect(env.inbox.find(escalatedInboxId(id))?.status).toBe("resolved");

    // Next tick runs verify: approval carries over via same diffKey, waits on CI.
    await tick();
    expect(item(id).stage).toBe("verifying");
    expect(item(id).checks.find((c) => c.name === "review")?.state).toBe("pass");

    // CI passes on new head -> re-escalates without needing another review.
    pr.checks = "success";
    await tick();
    expect(item(id).stage).toBe("escalated");
    expect(env.inbox.find(escalatedInboxId(id))?.status).toBe("open");
    expect(env.inbox.find(escalatedInboxId(id))?.body).toContain("CI passed on ccc3333");
    expect(env.gh.merges).toEqual([]);
  });

  it("withdraws and re-raises the dark-factory recorded decision on a new head", async () => {
    const { id, pr } = await openProtectedPr(["src/auth/login.ts", "test/login.test.ts"], {
      mode: "dark_factory",
      checks: "success",
      headSha: "aaa11110000001",
      diffKey: "same-diff",
    });
    await tick();
    review(id);
    await tick();
    expect(item(id).stage).toBe("escalated");
    expect(env.inbox.find(stuckDecisionId(id))?.status).toBe("open");

    pr.headSha = "ddd44440000004";
    pr.diffKey = "same-diff";
    pr.checks = "pending";
    later(OWNED_RECHECK_MS + 1000);
    await tick();
    expect(item(id).stage).toBe("verifying");
    expect(env.inbox.find(stuckDecisionId(id))?.status).toBe("resolved");

    pr.checks = "success";
    await tick();
    expect(item(id).stage).toBe("escalated");
    expect(env.inbox.find(stuckDecisionId(id))?.status).toBe("open");
    expect(env.gh.merges).toEqual([]);
  });

  it("asks after the review when the repository has no CI and requireCi is off", async () => {
    const { id } = await openProtectedPr(["src/auth/login.ts", "test/login.test.ts"], {
      checks: "none",
      tuning: { requireCi: false },
    });
    await tick();
    expect(item(id).stage).toBe("verifying");
    expect(env.inbox.find(escalatedInboxId(id))).toBeUndefined();

    review(id);
    await tick();
    expect(item(id).stage).toBe("escalated");
    expect(env.inbox.find(escalatedInboxId(id))?.body).toContain(
      "CI skipped (no CI configured; requireCi is off)",
    );
    expect(env.gh.merges).toEqual([]);
  });

  it("puts judgment-changing files in the first line of the escalation message and reason", async () => {
    const { id } = await openProtectedPr(
      [".github/workflows/ci.yml", "src/a.ts", "test/a.test.ts"],
      {
        checks: "success",
      },
    );
    await tick();
    review(id);
    await tick();
    const escalated = item(id);
    expect(escalated.stage).toBe("escalated");
    expect(escalated.reason?.split("\n")[0]).toBe(
      "Changes what judges pull requests: .github/workflows/ci.yml.",
    );
    expect(env.inbox.find(escalatedInboxId(id))?.body?.split("\n")[0]).toBe(
      "Changes what judges pull requests: .github/workflows/ci.yml.",
    );
    expect(env.gh.merges).toEqual([]);
  });

  it("withdraws readyForYou when a new head arrives with auto-merge off", async () => {
    const { id, pr } = await openProtectedPr(["src/a.ts", "test/a.test.ts"], {
      autoMerge: false,
      checks: "success",
      headSha: "aaa11110000001",
      diffKey: "d1",
    });
    await tick();
    review(id);
    await tick();
    expect(item(id).nudges.ready).toBeDefined();
    expect(env.inbox.find(readyInboxId(id))?.status).toBe("open");

    pr.headSha = "eee55550000005";
    pr.diffKey = "d2";
    pr.checks = "pending";
    later(READY_RECHECK_MS + 1000);
    await tick();
    expect(item(id).nudges.ready).toBeUndefined();
    expect(item(id).note).toMatch(/New commits since the approval|withdrawn/i);
    const readyInbox = env.inbox.find(readyInboxId(id));
    expect(readyInbox?.status).toBe("resolved");
    expect(readyInbox?.resolution).toMatchObject({ note: expect.stringMatching(/withdrawn/i) });
    expect(env.gh.comments.at(-1)?.body).toMatch(/Withdrew the earlier Agent Rishi ready-to-merge/);
    expect(env.gh.merges).toEqual([]);
  });

  it("leaves legacy escalated items (no escalated_head_* and unchanged head) untouched", async () => {
    const { id, pr } = await openProtectedPr(["src/auth/login.ts", "test/login.test.ts"], {
      checks: "pending",
      headSha: "leg11110000001",
    });
    // Simulate a pre-update item already in escalated with no escalated_head_* and pending checks.
    env.factory.data.updateItem(id, (i) => ({
      ...i,
      stage: "escalated",
      reason: "Touches protected areas (paths: src/auth/login.ts)",
      failureKind: "stuck",
      pr: pr.ref,
      nudges: { head_leg11110000001: env.now().toISOString() },
    }));
    later(OWNED_RECHECK_MS + 1000);
    await tick();
    expect(item(id).stage).toBe("escalated");
    expect(item(id).reason).toBe("Touches protected areas (paths: src/auth/login.ts)");
    expect(env.gh.merges).toEqual([]);
  });
});

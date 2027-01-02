import {
  type FactoryItem,
  type FactoryItemCost,
  type FactoryScorecardRow,
  FactoryTuning,
} from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyTaskComplexity,
  rankByScorecardCostEfficiency,
  selectCostAwareBuilder,
} from "../src/services/factory/cost-routing";
import { NO_LESSONS, reviewerPrompt } from "../src/services/factory/prompts";
import { pickReviewer } from "../src/services/factory/reviewer-choice";
import { scorecard } from "../src/services/factory/scorecard";
import { formatStaticQualitySection } from "../src/services/factory/static-quality";
import { sampleSession } from "./helpers";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

let env: FactoryEnv | undefined;
afterEach(() => {
  env?.close();
  env = undefined;
});

function makeItem(patch: Partial<FactoryItem> = {}): FactoryItem {
  const now = "2026-12-01T10:00:00.000Z";
  return {
    id: "item-1",
    projectId: "proj-1",
    workKey: "issue:10",
    title: "Add user setting toggle",
    summary: "Expose toggle in preferences",
    source: "issue",
    area: null,
    acceptanceCriteria: [],
    score: null,
    stage: "backlog",
    type: "feature",
    classification: null,
    earlierPrs: [],
    trust: "trusted",
    author: null,
    admittedBy: null,
    investigation: null,
    specApproval: null,
    issue: { number: 10, url: "https://github.com/acme/app/issues/10" },
    pr: null,
    builderSessionId: null,
    builderProvider: null,
    reviewerSessionId: null,
    reviewerProvider: null,
    reviewerNote: null,
    review: null,
    lessonsNote: null,
    seenCommenters: [],
    followUps: [],
    spotCheck: null,
    checks: [],
    attempts: 0,
    reason: null,
    stop: null,
    failureKind: null,
    rebuiltFrom: null,
    note: null,
    issueChangedAt: null,
    decisions: [],
    mergeSha: null,
    mergePath: null,
    revertOf: null,
    triageRequestedAt: null,
    nudges: {},
    pendingSwitch: null,
    pendingReviewerSwitch: null,
    largeChange: null,
    sessionsArchivedAt: null,
    earlierSessionIds: [],
    sessionIds: [],
    itemBudgetSince: null,
    stepSince: null,
    createdAt: now,
    updatedAt: now,
    mergedAt: null,
    finishedAt: null,
    ...patch,
  };
}

function makeRow(patch: Partial<FactoryScorecardRow> = {}): FactoryScorecardRow {
  return {
    key: "k",
    builder: { provider: "claude", model: "claude-opus-4-5" },
    reviewer: null,
    finished: 4,
    merged: 4,
    failed: 0,
    firstPass: 2,
    reviseRounds: 2,
    reverted: 0,
    medianMergeMs: 60_000,
    costUsd: 10,
    costPerMergeUsd: 2.5,
    costPerFirstPassMergeUsd: 5,
    firstPassRate: 0.5,
    estimatedUsd: 0,
    unpricedTurns: 0,
    apiEquivalent: false,
    spotChecked: 0,
    spotProblems: 0,
    ...patch,
  };
}

describe("M4: pre-review static quality gate", () => {
  it("injects <static_quality_report> into reviewerPrompt when duplicate or drift findings exist", () => {
    const repeatedBlock = [
      "+  const resolved = normalizeWorkspaceTarget(workspaceRoot, candidatePath);",
      "+  if (!resolved.startsWith(workspaceRoot)) {",
      "+    recordSecurityBoundaryRejection(workspaceRoot, candidatePath);",
      "+    throw new Error('Blocked escape outside project workspace root');",
      "+  }",
    ].join("\n");

    const pr = {
      qualityPatches: [
        {
          path: "apps/server/src/one.ts",
          patch: ["+function checkOne() {", repeatedBlock, "+}"].join("\n"),
        },
        {
          path: "apps/server/src/two.ts",
          patch: [
            "+function checkTwo() {",
            repeatedBlock,
            "+  // @ts-ignore bypass temporary type error",
            "+}",
          ].join("\n"),
        },
      ],
    };

    const section = formatStaticQualitySection(pr);
    expect(section).toContain("<static_quality_report>");
    expect(section).toContain("duplicate_block");
    expect(section).toContain("todo_or_ignore_drift");

    const prompt = reviewerPrompt(makeItem(), "vision", null, "main", false, NO_LESSONS, section);
    expect(prompt).toContain("<static_quality_report>");
    expect(prompt).toContain("apps/server/src/two.ts");

    const cleanSection = formatStaticQualitySection({
      qualityPatches: [{ path: "apps/server/src/clean.ts", patch: "+export const x = 1;" }],
    });
    expect(cleanSection).toBe("");
  });

  it("isolates independent reviewers in a detached PR head worktree by default and surfaces static quality in live loop", async () => {
    const activeEnv = createFactoryEnv({ providers: ["claude", "codex"] });
    env = activeEnv;
    const { item, tick, enable, backlogItem } = factorySteps(() => activeEnv);
    await enable("software_factory", {
      tuning: { builderProvider: "claude", reviewerProvider: "codex" },
    });
    expect(activeEnv.factory.data.loopOrNew(activeEnv.project.id).tuning.cleanReview).toBe(true);

    const work = backlogItem("Add validation helper", 41);
    await tick();
    const builderId = item(work.id).builderSessionId as string;

    const repeated = [
      "+  const safeRoot = normalizeSafePath(rootDir, targetFile);",
      "+  if (!safeRoot.startsWith(rootDir)) {",
      "+    recordSecurityBoundaryRejection(rootDir, targetFile);",
      "+    throw new Error('Path traversal outside project root rejected');",
      "+  }",
    ].join("\n");

    const opened = activeEnv.gh.openPr({
      sessionId: builderId,
      title: "Add validation helper",
      files: ["apps/server/src/guard-a.ts", "apps/server/src/guard-b.ts"],
    });
    opened.qualityPatches = [
      { path: "apps/server/src/guard-a.ts", patch: repeated },
      {
        path: "apps/server/src/guard-b.ts",
        patch: [repeated, "+// FIXME: temporary workaround"].join("\n"),
      },
    ];

    await activeEnv.setStatus(builderId, "idle");
    await tick();

    const updated = item(work.id);
    expect(updated.stage).toBe("verifying");
    expect(updated.reviewerProvider).toBe("codex");

    const reviewerStartReq = activeEnv.starts.find((r) => r.provider === "codex");
    expect(reviewerStartReq?.workspace).toMatchObject({
      mode: "worktree",
      detachedCommit: expect.any(String),
    });

    const brief =
      typeof reviewerStartReq?.input === "string"
        ? reviewerStartReq.input
        : (reviewerStartReq?.input?.text ?? "");
    expect(brief).toContain("<static_quality_report>");
    expect(brief).toContain("todo_or_ignore_drift");
    expect(brief).toContain("duplicate_block");
  });

  it("uses scorecard cost efficiency in live factory startBuilder when builderProvider is auto", async () => {
    const activeEnv = createFactoryEnv({ providers: ["claude", "codex"] });
    env = activeEnv;
    const { item, tick, enable, backlogItem } = factorySteps(() => activeEnv);
    await enable("software_factory", {
      tuning: { builderProvider: "auto" },
    });

    const seedSession = (id: string, provider: string, model: string, workKey: string) => {
      activeEnv.repo.create(
        {
          ...sampleSession,
          id,
          projectId: activeEnv.project.id,
          provider,
          model,
          status: "stopped",
          archivedAt: activeEnv.now().toISOString(),
          cwd: activeEnv.project.path,
          workKey,
        },
        { workspaceMode: "worktree", workspaceFallback: null, forced: null, queuedBehind: [] },
      );
      return id;
    };

    const claudeOldId = seedSession("old-claude", "claude", "claude-opus-4-5", "issue:1");
    const codexOldId = seedSession("old-codex", "codex", "gpt-5.5-mini", "issue:2");
    const mergedAt = activeEnv.now().toISOString();
    const createdAt = new Date(activeEnv.now().getTime() - 60 * 60 * 1000).toISOString();

    const oldClaude = backlogItem("Old complex feature", 1);
    activeEnv.factory.data.updateItem(oldClaude.id, (i) => ({
      ...i,
      stage: "merged",
      builderSessionId: claudeOldId,
      builderProvider: "claude",
      reviewerProvider: "codex",
      createdAt,
      mergedAt,
      finishedAt: mergedAt,
    }));

    const oldCodex = backlogItem("Old docs cleanup", 2);
    activeEnv.factory.data.updateItem(oldCodex.id, (i) => ({
      ...i,
      stage: "merged",
      type: "docs",
      builderSessionId: codexOldId,
      builderProvider: "codex",
      reviewerProvider: "claude",
      createdAt,
      mergedAt,
      finishedAt: mergedAt,
    }));
    activeEnv.spendOn(claudeOldId, 8);
    activeEnv.spendOn(codexOldId, 0.5);

    const newDocs = backlogItem("Update README docs guide", 99);
    activeEnv.factory.data.updateItem(newDocs.id, (i) => ({ ...i, type: "docs" }));

    await tick();

    const startedItem = item(newDocs.id);
    expect(startedItem.stage).toBe("building");
    expect(startedItem.builderProvider).toBe("codex");
    const startReq = activeEnv.starts.at(-1);
    expect(startReq?.provider).toBe("codex");
    expect(startReq?.model).toBe("gpt-5.5-mini");
  });
});

describe("M4: scorecard first-pass KPI and complexity/cost-aware routing", () => {
  it("computes costPerFirstPassMergeUsd and firstPassRate in scorecard rows", () => {
    const now = new Date("2026-12-01T12:00:00.000Z");
    const items: FactoryItem[] = [
      makeItem({
        id: "m1",
        stage: "merged",
        builderSessionId: "b1",
        builderProvider: "codex",
        reviewerSessionId: "r1",
        reviewerProvider: "claude",
        createdAt: "2026-12-01T08:00:00.000Z",
        mergedAt: "2026-12-01T10:00:00.000Z",
        finishedAt: "2026-12-01T10:00:00.000Z",
      }),
      makeItem({
        id: "m2",
        stage: "merged",
        attempts: 1,
        builderSessionId: "b1",
        builderProvider: "codex",
        reviewerSessionId: "r1",
        reviewerProvider: "claude",
        createdAt: "2026-12-01T09:00:00.000Z",
        mergedAt: "2026-12-01T11:00:00.000Z",
        finishedAt: "2026-12-01T11:00:00.000Z",
      }),
    ];
    const cost = (usd: number): FactoryItemCost => ({
      usd,
      tokens: 1000,
      estimatedUsd: 0,
      unpricedTurns: 0,
      turns: 1,
      sessions: 1,
      apiEquivalent: false,
      cap: null,
    });
    const card = scorecard(
      "proj-1",
      items,
      {
        models: new Map([
          ["b1", "gpt-5.5-mini"],
          ["r1", "claude-opus-4-5"],
        ]),
        costs: new Map([
          ["m1", cost(1)],
          ["m2", cost(2)],
        ]),
      },
      now,
      30,
    );
    expect(card.builders[0]).toMatchObject({
      merged: 2,
      firstPass: 1,
      costUsd: 3,
      costPerMergeUsd: 1.5,
      costPerFirstPassMergeUsd: 3,
      firstPassRate: 0.5,
    });
  });

  it("classifies low, standard, and high task complexity deterministically", () => {
    expect(classifyTaskComplexity(makeItem({ type: "docs", title: "Update README" }))).toBe("low");
    expect(classifyTaskComplexity(makeItem({ title: "Fix typo in settings label" }))).toBe("low");
    expect(
      classifyTaskComplexity(makeItem({ title: "Add sandbox namespace security boundary" })),
    ).toBe("high");
    expect(
      classifyTaskComplexity(
        makeItem({
          type: "docs",
          title: "Document database migration architecture & token security",
        }),
      ),
    ).toBe("high");
    expect(classifyTaskComplexity(makeItem({ title: "Add dark mode toggle button" }))).toBe(
      "standard",
    );
  });

  it("routes auto builders by cost-per-first-pass and complexity without overriding explicit settings or reviewer separation", () => {
    const mini = makeRow({
      key: "codex:gpt-5.5-mini",
      builder: { provider: "codex", model: "gpt-5.5-mini" },
      merged: 4,
      firstPass: 1,
      firstPassRate: 0.25,
      costUsd: 1,
      costPerMergeUsd: 0.25,
      costPerFirstPassMergeUsd: 1,
    });
    const sonnet = makeRow({
      key: "claude:claude-sonnet-4-5",
      builder: { provider: "claude", model: "claude-sonnet-4-5" },
      merged: 4,
      firstPass: 3,
      firstPassRate: 0.75,
      costUsd: 3,
      costPerMergeUsd: 0.75,
      costPerFirstPassMergeUsd: 1,
    });
    const opus = makeRow({
      key: "claude:claude-opus-4-5",
      builder: { provider: "claude", model: "claude-opus-4-5" },
      merged: 4,
      firstPass: 4,
      firstPassRate: 1,
      costUsd: 16,
      costPerMergeUsd: 4,
      costPerFirstPassMergeUsd: 4,
    });

    const autoTuning = FactoryTuning.parse({});

    // Low complexity -> cheapest effective cost & lightweight model preferred.
    const lowPick = selectCostAwareBuilder({
      item: makeItem({ type: "docs", title: "Document API usage" }),
      tuning: autoTuning,
      scorecardRows: [opus, sonnet, mini],
      availableProviders: ["claude", "codex"],
    });
    expect(lowPick.complexity).toBe("low");
    expect(lowPick.source).toBe("scorecard");
    expect(lowPick.wanted).toEqual({ provider: "codex", model: "gpt-5.5-mini" });

    // High complexity -> requires >= 50% first-pass rate and picks highest reliability first.
    const highPick = selectCostAwareBuilder({
      item: makeItem({ title: "Enforce SSH credential isolation and DB schema migration" }),
      tuning: autoTuning,
      scorecardRows: [mini, sonnet, opus],
      availableProviders: ["claude", "codex"],
    });
    expect(highPick.complexity).toBe("high");
    expect(highPick.wanted).toEqual({ provider: "claude", model: "claude-opus-4-5" });

    // Standard complexity -> ties on $1/1st-pass break toward higher first-pass rate (sonnet 75% > mini 25%).
    const standardPick = selectCostAwareBuilder({
      item: makeItem({ title: "Add filter dropdown to scorecard" }),
      tuning: autoTuning,
      scorecardRows: [mini, opus, sonnet],
      availableProviders: ["claude", "codex"],
    });
    expect(standardPick.complexity).toBe("standard");
    expect(standardPick.wanted).toEqual({ provider: "claude", model: "claude-sonnet-4-5" });

    // Explicit builder selection is NEVER overridden by scorecard routing.
    const explicitPick = selectCostAwareBuilder({
      item: makeItem({ type: "docs", title: "Document API usage" }),
      tuning: { ...autoTuning, builderProvider: "claude", builderModel: "claude-opus-4-5" },
      scorecardRows: [mini],
      availableProviders: ["claude", "codex"],
    });
    expect(explicitPick.source).toBe("explicit");
    expect(explicitPick.wanted).toEqual({ provider: "claude", model: "claude-opus-4-5" });

    // Unavailable providers are filtered out cleanly.
    const rankedOnlyClaude = rankByScorecardCostEfficiency([mini, sonnet], {
      complexity: "low",
      availableProviders: ["claude"],
    });
    expect(rankedOnlyClaude.map((r) => r.builder?.provider)).toEqual(["claude"]);

    // Independent cross-provider reviewer invariant remains strictly preserved.
    const reviewer = pickReviewer({
      author: { provider: lowPick.wanted.provider, model: lowPick.wanted.model },
      tuning: autoTuning,
      available: ["claude", "codex"],
      unavailable: [],
    });
    expect(reviewer).toMatchObject({ wait: false, crossProvider: true, provider: "claude" });
  });
});

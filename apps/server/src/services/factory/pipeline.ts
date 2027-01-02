import type {
  FactoryAnalysisReport,
  FactoryItem,
  FactoryReproductionReport,
  Investigation,
  Session,
} from "@agent-rishi/contracts";
import { badRequest } from "../errors";
import { type FactoryContext, raiseInbox } from "./context";
import { fixStep, implementStep } from "./prompts";
import { SPEC_AWAITS_APPROVAL } from "./prompts-spec";
import { formatSpecScopeMarkdown, pickSpecScope } from "./scope-check";
import {
  approvalOnSubmit,
  comment,
  raiseSpecInbox,
  specGateOn,
  specPending,
} from "./spec-approval";

/**
 * The first step of the bug and feature pipelines (§10.1). The builder reproduces the bug or
 * analyzes the feature request and reports it; the answer to that tool call is the next step
 * (Create fix, Implement feature), so the same session carries on in the same turn. A bug that
 * doesn't reproduce, or a request that is done already, unclear or out of scope, stops here
 * with a comment on the issue. With spec approval on, a feature's spec waits for a person first
 * (`spec-approval.ts`); the loop sends their decision.
 */

function builderItem(ctx: FactoryContext, session: Session): FactoryItem {
  const item = session.projectId
    ? ctx.store
        .items(session.projectId, ["building"])
        .find((i) => i.builderSessionId === session.id)
    : undefined;
  if (!item) throw badRequest("You are not building a factory work item", "not_a_builder");
  return item;
}

function details(...parts: Array<[string, string | undefined]>): string | null {
  const text = parts
    .filter(([, v]) => v?.trim())
    .map(([label, v]) => `${label}:\n${v?.trim()}`)
    .join("\n\n");
  return text ? text.slice(0, 12_000) : null;
}

/** Stop an item after its first step, telling the issue and the user why. */
async function stopAfterInvestigation(
  ctx: FactoryContext,
  item: FactoryItem,
  investigation: Investigation,
  reason: string,
  issueText: string,
): Promise<void> {
  ctx.store.updateItem(item.id, (i) => ({
    ...i,
    stage: "rejected",
    investigation,
    reason,
    note: null,
    finishedAt: ctx.now().toISOString(),
  }));
  await comment(ctx, item, issueText);
  raiseInbox(ctx, {
    id: `inbox:factory-stopped:${item.id}`,
    kind: "automation_result",
    notify: "factory",
    priority: "low",
    projectId: item.projectId,
    sessionId: item.builderSessionId,
    issue: item.issue,
    title: `Factory stopped: ${item.title}`,
    body: `${reason}. Retry it from the factory panel once the issue has what it needs.`,
  });
}

/** `factory_report_reproduction`: the bug pipeline's Reproduce step. */
export async function reportReproduction(
  ctx: FactoryContext,
  session: Session,
  report: FactoryReproductionReport,
): Promise<{ recorded: boolean; next: string }> {
  const item = builderItem(ctx, session);
  if (item.type !== "bug") {
    throw badRequest(`This is a ${item.type ?? "untyped"} item, not a bug`, "wrong_pipeline");
  }
  if (item.investigation) {
    const related = ctx.store.loopOrNew(item.projectId, ctx.now()).tuning.relatedTests;
    return {
      recorded: false,
      next: `Already recorded. Carry on:\n\n${fixStep(item, ctx.sessions.docsAccess?.(session.provider), related)}`,
    };
  }
  if (report.reproduced) {
    if (report.exitCode === 0) {
      throw badRequest(
        "Reproduction command exited 0: provide non-zero failing exitCode and failing output",
        "zero_exit_code",
      );
    }
    if (!report.testPath?.trim()) {
      throw badRequest(
        "Reproduction requires a repository-relative `testPath` for the failing test or probe",
        "missing_reproduction_test",
      );
    }
    if (!report.evidence?.trim()) {
      throw badRequest(
        "Reproduction requires failing command/test output in `evidence`",
        "missing_reproduction_evidence",
      );
    }
  }
  const investigation: Investigation = {
    kind: "reproduction",
    outcome: report.reproduced ? "reproduced" : "not_reproduced",
    summary: report.summary,
    details: details(
      ["Steps", report.steps],
      ["Command", report.command],
      ["Exit code", report.exitCode !== undefined ? String(report.exitCode) : undefined],
      ["Output", report.evidence],
    ),
    testPath: report.testPath?.trim() || null,
    at: ctx.now().toISOString(),
  };
  if (!report.reproduced) {
    await stopAfterInvestigation(
      ctx,
      item,
      investigation,
      `Could not reproduce: ${report.summary}`,
      [
        "**Agent Rishi software factory**: I could not reproduce this.",
        "",
        report.summary,
        report.steps
          ? `\n<details><summary>What I tried</summary>\n\n${report.steps}\n\n</details>`
          : "",
        "",
        "Please add what's missing (versions, exact steps, expected and actual behaviour). A maintainer can then retry it from Agent Rishi.",
      ].join("\n"),
    );
    return {
      recorded: true,
      next: "Recorded as not reproduced. The item stops here and the issue asks for more information. Call `finish` now with outcome `blocked`.",
    };
  }
  const updated = ctx.store.updateItem(item.id, (i) => ({ ...i, investigation, note: null }));
  await comment(
    ctx,
    item,
    [
      `**Agent Rishi software factory**: reproduced. ${report.summary}`,
      investigation.testPath ? `\nReproduction: \`${investigation.testPath}\`` : "",
      report.evidence
        ? `\n<details><summary>Failing output</summary>\n\n\`\`\`text\n${report.evidence.replace(/```/g, "ʼʼʼ").slice(0, 6_000)}\n\`\`\`\n\n</details>`
        : "",
      "\nNext: Create fix.",
    ].join("\n"),
  );
  const related = ctx.store.loopOrNew(item.projectId, ctx.now()).tuning.relatedTests;
  return {
    recorded: true,
    next: fixStep(updated, ctx.sessions.docsAccess?.(session.provider), related),
  };
}

const STOP_REASON: Record<Exclude<FactoryAnalysisReport["decision"], "implement">, string> = {
  already_done: "Already possible",
  needs_info: "Needs more information",
  out_of_scope: "Out of scope for the vision",
};

/** `factory_submit_analysis`: the feature pipeline's Analyze step. */
export async function submitAnalysis(
  ctx: FactoryContext,
  session: Session,
  report: FactoryAnalysisReport,
): Promise<{ recorded: boolean; next: string }> {
  const item = builderItem(ctx, session);
  if (item.type !== "feature") {
    throw badRequest(`This is a ${item.type ?? "untyped"} item, not a feature`, "wrong_pipeline");
  }
  // A person asked for changes to the spec on record: this analysis replaces it.
  const revising = item.specApproval?.state === "changes_requested";
  if (item.investigation && !revising) {
    if (specPending(item))
      return { recorded: false, next: `Already recorded. ${SPEC_AWAITS_APPROVAL}` };
    const related = ctx.store.loopOrNew(item.projectId, ctx.now()).tuning.relatedTests;
    return {
      recorded: false,
      next: `Already recorded. Carry on:\n\n${implementStep(item, ctx.sessions.docsAccess?.(session.provider), related)}`,
    };
  }
  const investigation: Investigation = {
    kind: "analysis",
    outcome: report.decision,
    summary: report.summary,
    details: report.spec?.trim().slice(0, 12_000) || null,
    ...pickSpecScope(report),
    testPath: null,
    at: ctx.now().toISOString(),
  };
  if (report.decision !== "implement") {
    const label = STOP_REASON[report.decision];
    await stopAfterInvestigation(
      ctx,
      item,
      investigation,
      `${label}: ${report.summary}`,
      [
        `**Agent Rishi software factory**: analyzed, and not building it. **${label}.**`,
        "",
        report.summary,
        "",
        "A maintainer can retry it from Agent Rishi once that changes.",
      ].join("\n"),
    );
    return {
      recorded: true,
      next: "Recorded. The item stops here and the issue says why. Call `finish` now with outcome `blocked`.",
    };
  }
  // With spec approval on (software factory), a person approves the spec before it is built.
  const gated = specGateOn(
    ctx.projects.get(item.projectId),
    ctx.store.loopOrNew(item.projectId, ctx.now()),
  );
  const updated = ctx.store.updateItem(item.id, (i) => ({
    ...i,
    investigation,
    acceptanceCriteria: report.acceptanceCriteria ?? i.acceptanceCriteria,
    specApproval: approvalOnSubmit(ctx, i, gated),
    note: gated ? "Waiting for you to approve the spec" : null,
  }));
  // Before the comment: the person can decide at once, and a slow GitHub delays nobody.
  if (gated) raiseSpecInbox(ctx, updated);
  const scopeMd = formatSpecScopeMarkdown(report);
  await comment(
    ctx,
    item,
    [
      `**Agent Rishi software factory**: ${revising ? "revised the analysis" : "analyzed"}. ${report.summary}`,
      "",
      "<details><summary>Spec</summary>",
      "",
      investigation.details ?? "",
      ...(scopeMd ? ["", scopeMd] : []),
      "",
      "</details>",
      "",
      "Acceptance criteria:",
      ...updated.acceptanceCriteria.map((c) => `- [ ] ${c}`),
      "",
      gated
        ? "Next: a maintainer approves the spec in Agent Rishi (or asks for changes) before it is built."
        : "Next: Implement.",
    ].join("\n"),
  );
  const related = ctx.store.loopOrNew(item.projectId, ctx.now()).tuning.relatedTests;
  return {
    recorded: true,
    next: gated
      ? SPEC_AWAITS_APPROVAL
      : implementStep(updated, ctx.sessions.docsAccess?.(session.provider), related),
  };
}

import {
  closeSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { PlanningRun } from "@agent-rishi/contracts";
import { DiskWorkspace, tempPathFor } from "@agent-rishi/providers";
import { approvedPlanningInputs } from "./planning-state";

type ApprovedInputs = NonNullable<ReturnType<typeof approvedPlanningInputs>>;

function documentMarkdown({ approval, plan, estimate }: ApprovedInputs): Buffer {
  const costByTask = new Map(
    estimate.costByTaskUsd.map(({ taskKey, costUsd }) => [taskKey, costUsd]),
  );
  const modelByTask = new Map(estimate.modelPlan.map(({ taskKey, model }) => [taskKey, model]));
  const section = (title: string, entries: string[]) =>
    entries.length ? [`## ${title}\n${entries.map((entry) => `- ${entry}`).join("\n")}`] : [];
  const tasks = plan.tasks.map((task) =>
    [
      `### ${task.title} (${task.taskKey})`,
      task.description,
      ...(task.dependencies.length ? [`Depends on ${task.dependencies.join(", ")}.`] : []),
      `Estimated cost USD ${costByTask.get(task.taskKey)} with ${modelByTask.get(task.taskKey)}.`,
      `Acceptance criteria\n${task.acceptanceCriteria.map((entry) => `- [ ] ${entry}`).join("\n")}`,
    ].join("\n\n"),
  );
  const { low, high } = estimate.estimatedRangeUsd;
  const markdown = [
    "# Approved plan",
    plan.goal,
    `Plan v${approval.planVersion} · Estimate v${approval.estimateVersion} · Approved ${approval.approvedAt}`,
    `Estimated USD ${low}–${high}. Approved cap USD ${approval.approvedCapUsd}.`,
    ...section("In scope", plan.inScope),
    ...section("Out of scope", plan.outOfScope),
    ...section("Risks", plan.risks),
    ...section("Budget assumptions", estimate.assumptions),
    "## Tasks",
    ...tasks,
  ].join("\n\n");
  return Buffer.from(`${markdown}\n`, "utf8");
}

/** Publish a complete document once. A restart can adopt the same file after a crash before save. */
export function savePlanningDocument(run: PlanningRun, root: string, home: string): string {
  const inputs = approvedPlanningInputs(run);
  if (!run.workspaceOutput || run.stage !== "document" || !inputs) {
    throw new Error("Missing approved workspace plan");
  }
  if (!/^[a-f0-9-]{36}$/.test(run.id)) throw new Error("Invalid workspace plan ID");
  const path = `plans/${run.id}.md`;
  const bytes = documentMarkdown(inputs);
  const workspace = new DiskWorkspace(root, home);
  const target = workspace.writable(path, true);
  const temp = tempPathFor(target);
  const fd = openSync(temp, "wx");
  try {
    try {
      writeFileSync(fd, bytes, { flush: true });
    } finally {
      closeSync(fd);
    }
    linkSync(temp, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const prior = workspace.readable(path);
    if (
      !lstatSync(target).isFile() ||
      prior.sizeBytes !== bytes.length ||
      !readFileSync(prior.real).equals(bytes)
    ) {
      throw new Error("A different file already exists at the plan path");
    }
  } finally {
    rmSync(temp, { force: true });
  }
  return path;
}

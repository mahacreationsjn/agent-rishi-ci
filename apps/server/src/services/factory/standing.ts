import type { FactoryItem, FactoryItemStage, Project } from "@agent-rishi/contracts";
import type { FactoryContext } from "./context";
import { closeInboxFor } from "./merge";
import { isBusy } from "./session-state";
import { isTrustedAuthor, trustedLogins } from "./trust";

/**
 * What unfinished work rests on, checked again each tick: the project still uses the repository the
 * work is in, and still trusts who asked for it. Both were settled when the item was taken in, and
 * both can change while it is worked on.
 */

const NOT_STARTED: readonly FactoryItemStage[] = ["ignored", "candidate", "backlog"];
const UNDER_WAY: readonly FactoryItemStage[] = [
  "building",
  "verifying",
  "watching",
  "failed",
  "escalated",
  "reverted",
];

/** The `owner/repo` of a GitHub address, lower-cased; null for another address. */
function repoOf(url: string | undefined): string | null {
  const [, owner, repo] = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\//.exec(url ?? "") ?? [];
  return owner && repo ? `${owner}/${repo}`.toLowerCase() : null;
}

/** Whether the item's issue or pull request is in another repository than the project's. */
export function isElsewhere(project: Project, item: Pick<FactoryItem, "issue" | "pr">): boolean {
  if (project.kind !== "github") return false;
  const own = `${project.github.owner}/${project.github.repo}`.toLowerCase();
  return [item.pr?.url, item.issue?.url].some((url) => {
    const repo = repoOf(url);
    return repo !== null && repo !== own;
  });
}

/**
 * The project moved to another repository: its numbers mean other issues and pull requests there,
 * so work from the one before ends.
 */
export async function settleMovedRepo(ctx: FactoryContext, project: Project): Promise<void> {
  for (const item of ctx.store.items(project.id, [...NOT_STARTED, ...UNDER_WAY])) {
    if (!isElsewhere(project, item)) continue;
    for (const id of [item.builderSessionId, item.reviewerSessionId]) {
      const session = id ? ctx.repo.find(id)?.session : undefined;
      if (session && isBusy(session)) await ctx.sessions.stop(session.id);
    }
    const merged = item.stage === "watching" || item.stage === "reverted";
    ctx.store.updateItem(item.id, (i) => ({
      ...i,
      stage: merged ? "merged" : "rejected",
      reason: "The project moved to another GitHub repository",
      failureKind: null,
      note: null,
      finishedAt: ctx.now().toISOString(),
    }));
    closeInboxFor(ctx, item.id, "The project moved to another GitHub repository");
  }
}

/**
 * An author who is no longer trusted: work not started yet waits for a person to let it in, and
 * work under way goes on, but a person merges it.
 */
export async function settleTrust(ctx: FactoryContext, project: Project): Promise<void> {
  const byName = trustedLogins(project.factoryLimits, null);
  const doubted = ctx.store
    .items(project.id, [...NOT_STARTED, ...UNDER_WAY])
    .filter((i) => i.source === "issue" && i.trust === "trusted" && i.author)
    .filter((i) => !isTrustedAuthor(i.author, byName));
  if (doubted.length === 0) return;
  const viewer = await ctx.github.viewerLogin().catch(() => null);
  if (viewer === null) return;
  const trusted = trustedLogins(project.factoryLimits, viewer);
  for (const item of doubted.filter((i) => !isTrustedAuthor(i.author, trusted))) {
    const waits = NOT_STARTED.includes(item.stage);
    ctx.store.updateItem(item.id, (i) => ({
      ...i,
      ...(waits
        ? {
            stage: "ignored" as const,
            trust: "untrusted" as const,
            reason: `Opened by @${i.author}, who is no longer a trusted author`,
            note: null,
          }
        : {
            trust: "admitted" as const,
            note: `@${i.author} is no longer a trusted author: a person merges it`,
          }),
    }));
  }
}

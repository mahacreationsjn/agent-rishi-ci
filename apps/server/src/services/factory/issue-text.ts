import type { FactoryItem, FactoryItemStage, GithubIssue, Project } from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import type { FactoryContext } from "./context";
import { issueSummary } from "./intake";
import { collectInboxDecisions } from "./item-decisions";

/**
 * The issue's text on GitHub and the text a work item holds. The stored title and summary are
 * the text the current work began with: they are read again whenever work starts (its first
 * start from the queue, a retry and a rebuild), so a corrected issue is what the builder gets.
 * While work is under way the stored text stays as it started, and a change on GitHub is noted
 * on the item and in the reviewer's brief instead of reaching the builder in the middle.
 */

/** What a start from the queue should do with the item. */
export type StartPrep =
  | {
      start: true;
      item: FactoryItem /** Set when the issue's text changed and the note says so. */;
      note: string | null;
    }
  | {
      start: false /** Why it waits, when it is the store's note to write. */;
      note: string | null;
    };

const UNDER_WAY: readonly FactoryItemStage[] = ["building", "verifying", "failed", "escalated"];

function textOf(issue: Pick<GithubIssue, "title" | "body">) {
  return { title: issue.title, summary: issueSummary(issue.body) };
}

type IssueText = Pick<FactoryItem, "title" | "summary">;

const differs = (a: IssueText, b: IssueText) => a.title !== b.title || a.summary !== b.summary;

function changedWhat(
  item: Pick<FactoryItem, "title" | "summary">,
  fresh: { title: string; summary: string },
): string {
  const title = item.title !== fresh.title;
  const body = item.summary !== fresh.summary;
  return title && body ? "title and body" : title ? "title" : "body";
}

/**
 * Read the issue again before a builder starts. A trusted item follows the new text, and a new
 * analysis (and spec approval) is required when the text changed. An issue let in from an
 * untrusted author never changes what was let in: it goes back to ignored for a person to let
 * in again. When GitHub can't be read the item waits for the next tick.
 */
export async function prepareItemForStart(
  ctx: FactoryContext,
  projectId: string,
  raw: FactoryItem,
): Promise<StartPrep> {
  let item = collectInboxDecisions(ctx, raw);
  if (item.source !== "issue" || !item.issue) return { start: true, item, note: null };
  let fresh: Pick<GithubIssue, "title" | "body">;
  try {
    fresh = await ctx.github.freshIssue(projectId, item.issue.number);
  } catch (error) {
    return {
      start: false,
      note: `Waiting: could not read issue #${item.issue.number} from GitHub (${errorMessage(error)}); trying again`,
    };
  }
  const next = textOf(fresh);
  if (!differs(item, next)) {
    if (item.issueChangedAt !== null || item.issue.title !== item.title) {
      item = ctx.store.updateItem(item.id, (i) => ({
        ...i,
        issue: i.issue ? { ...i.issue, title: next.title } : i.issue,
        issueChangedAt: null,
      }));
    }
    return { start: true, item, note: null };
  }
  if (item.trust !== "trusted") {
    // Somebody let in the old text. Changing the issue doesn't let in the new one.
    ctx.store.updateItem(item.id, (i) => ({
      ...i,
      title: next.title,
      summary: next.summary,
      issue: i.issue ? { ...i.issue, title: next.title } : i.issue,
      issueChangedAt: null,
      stage: "ignored",
      trust: "untrusted",
      admittedBy: null,
      investigation: null,
      specApproval: null,
      ...(i.investigation?.kind === "analysis" ? { acceptanceCriteria: [] } : {}),
      reason: `Opened by ${i.author ? `@${i.author}` : "an unknown author"}, who is not a trusted author: the issue changed, let it in again`,
      note: null,
      finishedAt: null,
    }));
    return { start: false, note: null };
  }
  const what = changedWhat(item, next);
  const note = `Issue #${item.issue.number} changed on GitHub: ${what} updated`;
  const updated = ctx.store.updateItem(item.id, (i) => ({
    ...i,
    title: next.title,
    summary: next.summary,
    issue: i.issue ? { ...i.issue, title: next.title } : i.issue,
    issueChangedAt: null,
    // A new text means a new analysis, and an approved spec needs its approval again.
    investigation: null,
    specApproval: null,
    ...(i.investigation?.kind === "analysis" ? { acceptanceCriteria: [] } : {}),
    note,
  }));
  return { start: true, item: updated, note };
}

/**
 * Note on items under way when their issue's text changes on GitHub (and clear the note when it
 * is back to what the work began with). The work itself and its stored text stay as they began;
 * the item's page and the reviewer's brief say the issue changed. It compares with the synced
 * issue, which costs no request on every tick; only a difference is read on GitHub once, since
 * the sync may be older than the text the work began with. A read that fails changes nothing.
 */
export async function settleIssueChanges(ctx: FactoryContext, project: Project): Promise<void> {
  for (const item of ctx.store.items(project.id, [...UNDER_WAY])) {
    if (item.source !== "issue" || !item.issue) continue;
    const synced = ctx.github.issue(project.id, item.issue.number);
    if (!synced) continue;
    if (!differs(item, textOf(synced))) {
      if (item.issueChangedAt !== null)
        ctx.store.updateItem(item.id, (i) => ({ ...i, issueChangedAt: null }));
      continue;
    }
    if (item.issueChangedAt !== null) continue;
    try {
      const fresh = await ctx.github.freshIssue(project.id, item.issue.number);
      if (!differs(item, textOf(fresh))) continue;
    } catch (error) {
      ctx.log?.(`factory: issue #${item.issue.number}: ${errorMessage(error)}`);
      continue;
    }
    const at = ctx.now().toISOString();
    ctx.store.updateItem(item.id, (i) => ({ ...i, issueChangedAt: at }));
  }
}

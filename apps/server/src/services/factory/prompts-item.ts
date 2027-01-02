import type { FactoryItem, FactoryItemDecision } from "@agent-rishi/contracts";
import { block } from "./prompt-block";

/** What a project manager or a person decided for this item, in a part of its own. */
export function decisionsBlock(
  decisions: readonly FactoryItemDecision[] | undefined | null,
): string {
  if (!decisions || decisions.length === 0) return "";
  const lines = decisions.map((d) => {
    const why = d.reasoning?.trim() ? `\n  Why: ${d.reasoning.trim()}` : "";
    return `- Question: ${d.question.trim()}\n  Decision: ${d.decision.trim()}${why}\n  By: ${d.by}, at ${d.at}`;
  });
  return block(
    "decisions",
    [
      "These decisions were made for this item by a project manager or a person. They are what was decided for this item, and the work must follow them:",
      ...lines,
    ].join("\n"),
  );
}

function issueLine(item: FactoryItem): string {
  return item.issue
    ? `GitHub issue #${item.issue.number} (${item.issue.url}): **${item.title}**`
    : `**${item.title}**`;
}

function issueBlock(item: FactoryItem): string {
  return block("issue", item.summary.trim() || item.title);
}

/** The task line, the issue and what was decided for this item. */
export function taskLines(item: FactoryItem): string[] {
  const decided = decisionsBlock(item.decisions ?? []);
  return [`Task: ${issueLine(item)}`, issueBlock(item), ...(decided ? ["", decided] : [])];
}

/** The reviewer's note when the issue changed on GitHub while the work was under way. */
export function issueChangedNote(item: FactoryItem): string {
  if (!item.issueChangedAt) return "";
  const link = item.issue ? ` (${item.issue.url})` : "";
  return `Note: the issue changed on GitHub since this work began${link}. The builder and its spec were given the earlier text: judge the change against the current issue too, and say in your verdict if it no longer matches.`;
}

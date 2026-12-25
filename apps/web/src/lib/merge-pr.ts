import type { GithubPrDetails } from "@agent-rishi/contracts";
import { useState } from "react";

/**
 * The commit of a pull request the user is looking at: its head when it was first shown here. Pages
 * keep reading it, and commits pushed since are only looked at once the user says so (`look`).
 */
export function useSeenHead(pr: Pick<GithubPrDetails, "id" | "headSha"> | undefined) {
  const [seen, setSeen] = useState<{ id: string; head: string | null } | null>(null);
  if (pr && seen?.id !== pr.id) setSeen({ id: pr.id, head: pr.headSha });
  const head = pr && seen?.id === pr.id ? seen.head : (pr?.headSha ?? null);
  return {
    head,
    moved: Boolean(pr && pr.headSha !== head),
    look: () => pr && setSeen({ id: pr.id, head: pr.headSha }),
  };
}

/** Why a pull request can't be merged from here now; null when it can. */
export function mergeBlock(pr: GithubPrDetails, moved: boolean): string | null {
  if (!pr.headSha) return "GitHub didn't say which commit it is at";
  if (moved) return "New commits were pushed since you opened it";
  if (pr.mergeable === "conflicting") return "Has merge conflicts";
  if (pr.checks.state === "failure") return "Checks failed";
  if (pr.checks.state === "pending") return "Checks are still running";
  return null;
}

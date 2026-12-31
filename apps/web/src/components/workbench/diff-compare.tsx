import type { DiffAgainst, DiffScope, RestoreFilesRequest, Session } from "@agent-rishi/contracts";
import { Link } from "@tanstack/react-router";
import { GitCompareArrows } from "lucide-react";
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import type { ForkRelation, RelatedSession } from "@/lib/fork-origin";
import { ago } from "@/lib/format";

/**
 * Comparing a session's code with a related session's (§12.3): the "Compare with" entries of
 * the Diff panel's view menu, and the legend that says which side is which.
 */

const RELATION: Record<ForkRelation, string> = {
  source: "source",
  fork: "fork",
  handoff: "hand-off",
  sibling: "sibling",
};

/** How the Diff panel names a session: its title, else its purpose. */
export const sessionName = (s: Session | undefined) =>
  s ? (s.title ?? s.purpose) : "another session";

export function scopeLabel(
  scope: DiffScope,
  turns: { id: string; label: string }[],
  compareWith: Session | undefined,
): string {
  if (scope.kind === "session") return "All changes";
  if (scope.kind === "uncommitted") return "Uncommitted";
  if (scope.kind === "compare") return `vs ${sessionName(compareWith)}`;
  return turns.find((t) => t.id === scope.turnId)?.label ?? "Turn";
}

/**
 * Where "restore" puts files back to: the session baseline, or the state before a turn. None
 * for uncommitted work, nor for a comparison, whose `−` side is another session's code.
 */
export function restoreTarget(scope: DiffScope): Omit<RestoreFilesRequest, "paths"> | null {
  if (scope.kind === "session") return { index: 0 };
  if (scope.kind === "turn") return { turnId: scope.turnId };
  return null;
}

/** Title and body for the Diff panel's empty state (lost checkpoint, comparison, or none yet). */
export function diffEmptyState(opts: {
  lostReason?: string | null;
  comparing: boolean;
  compareWith: Session | undefined;
  noCheckpoints: boolean;
}): { title: string; body: string } {
  if (opts.lostReason) {
    return {
      title: "Checkpoint lost",
      body: `This checkpoint was damaged after an unclean stop (${opts.lostReason}) and moved aside. Undo offers the previous checkpoint.`,
    };
  }
  if (opts.comparing) {
    return {
      title: `Same code as ${sessionName(opts.compareWith)}`,
      body: "This session's files match its latest checkpoint.",
    };
  }
  return {
    title: "No changes yet",
    body: opts.noCheckpoints
      ? "Diffs appear once the session's first checkpoint is written."
      : "Diffs appear here from the session's turn checkpoints.",
  };
}

/** The view menu's "Compare with" section; nothing when no session is related. */
export function CompareMenuItems({
  related,
  onPick,
}: {
  related: RelatedSession[];
  onPick: (sessionId: string) => void;
}) {
  if (related.length === 0) return null;
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuLabel className="text-2xs">Compare with</DropdownMenuLabel>
      {related.map(({ session, relation }) => (
        <DropdownMenuItem key={session.id} onSelect={() => onPick(session.id)}>
          <GitCompareArrows className="text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{sessionName(session)}</span>
          <span className="shrink-0 text-2xs text-muted-foreground">
            {RELATION[relation]}
            {session.archivedAt ? " · archived" : ""}
          </span>
        </DropdownMenuItem>
      ))}
    </>
  );
}

/**
 * Which side of a comparison is which: `−` lines are the other session's latest checkpoint,
 * `+` lines this session's files as they are now.
 */
export function CompareLegend({
  sessionId,
  other,
  against,
}: {
  /** The session compared with. */
  sessionId: string;
  other: Session | undefined;
  /** Its checkpoint the diff starts from, once loaded. */
  against: DiffAgainst | undefined;
}) {
  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-0.5 border-b border-border px-3 py-1.5 text-2xs text-muted-foreground"
      data-testid="compare-legend"
    >
      <span className="flex min-w-0 items-center gap-1">
        <span className="font-mono text-diff-del" aria-hidden>
          −
        </span>
        <Link
          to="/sessions/$sessionId"
          params={{ sessionId }}
          className="min-w-0 truncate text-foreground hover:underline"
          title={`Open ${sessionName(other)}`}
        >
          {sessionName(other)}
        </Link>
        {against && (
          <span className="shrink-0">
            {against.index === 0 ? "as it started" : "as of its last turn"}, {ago(against.at)}
          </span>
        )}
      </span>
      <span className="flex shrink-0 items-center gap-1">
        <span className="font-mono text-diff-add" aria-hidden>
          +
        </span>
        this session, now
      </span>
    </div>
  );
}

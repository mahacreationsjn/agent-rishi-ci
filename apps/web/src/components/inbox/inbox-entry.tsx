import {
  FACTORY_DECISION_INBOX_PREFIX,
  type InboxItem,
  InboxSettlement,
  inboxReport,
  inboxReportMoney,
  totalBudgetHeld,
} from "@agent-rishi/contracts";
import { Link } from "@tanstack/react-router";
import { ArrowUpRight, CircleDot, GitPullRequest } from "lucide-react";
import { ProjectTile } from "@/components/shell/sidebar/project-group";
import { ApprovalCard } from "@/components/thread/cards/approval-card";
import { QuestionCard } from "@/components/thread/cards/question-card";
import { Markdown } from "@/components/thread/markdown";
import { Skeleton } from "@/components/ui/skeleton";
import { ago } from "@/lib/format";
import { formatHeldCounts } from "@/lib/held-text";
import { platform } from "@/lib/platform";
import { useProject, useTranscript } from "@/lib/queries";
import type { TranscriptState } from "@/lib/transcript/reducer";
import { cn } from "@/lib/utils";
import { FactoryInboxCard, factoryInboxKind } from "./factory-inbox";
import { InboxActions, PrReviewStatus } from "./inbox-actions";
import { PmRestore, pmDismissalReason } from "./pm-restore";
import { TriageCard } from "./triage-card";

/** The plan a plan approval asks about: the latest plan before it in the same turn. */
function planBefore(transcript: TranscriptState, itemId: string): string | undefined {
  const entry = transcript.items[itemId];
  if (!entry) return undefined;
  const ids = transcript.threads[entry.threadId]?.itemIds ?? [];
  for (let i = ids.indexOf(itemId) - 1; i >= 0; i--) {
    const before = transcript.items[ids[i] ?? ""];
    if (!before || before.turnId !== entry.turnId) return undefined;
    if (before.item.kind === "plan") return before.item.text;
  }
  return undefined;
}

/** The mirrored approval or question, answered with the same card as the transcript. */
function MirroredRequest({ item }: { item: InboxItem }) {
  // The latest turn, reaching back to the request if it is older.
  const { transcript } = useTranscript(item.sessionId ?? undefined, {
    turns: 1,
    ...(item.itemId ? { item: item.itemId } : {}),
  });
  const mirrored = item.itemId ? transcript?.items[item.itemId]?.item : undefined;
  if (!item.sessionId) return null;
  if (!transcript) return <Skeleton className="h-24 w-full rounded-xl" />;
  if (mirrored?.kind === "approval_request") {
    const plan =
      mirrored.action === "plan" && item.itemId ? planBefore(transcript, item.itemId) : undefined;
    return <ApprovalCard item={mirrored} sessionId={item.sessionId} compact plan={plan} />;
  }
  if (mirrored?.kind === "user_question")
    return <QuestionCard item={mirrored} sessionId={item.sessionId} />;
  return (
    <div className="rounded-xl border border-border bg-card px-4 py-3">
      <h2 className="text-[14px] font-medium">{item.title}</h2>
      {item.body && <p className="mt-1 text-[13px] text-muted-foreground">{item.body}</p>}
    </div>
  );
}

/** Why Agent Rishi settled the item by itself ("PR #12 merged"), when it did. */
function settledNote(item: InboxItem): string | null {
  const parsed = InboxSettlement.safeParse(item.resolution);
  return parsed.success ? parsed.data.note : null;
}

/** DOM id of an inbox entry (a conflict card too), for scrolling it into view. */
export function inboxEntryId(itemId: string): string {
  return `inbox-item-${itemId}`;
}

/** The ring around the entry a toast's Open went to. */
export const FOCUSED_ENTRY =
  "rounded-xl ring-2 ring-primary/50 ring-offset-4 ring-offset-background";

const ATTENTION = {
  decision: "Decision needed",
  review: "Review",
  attention: "Needs attention",
} as const;

function BudgetReport({ scope, spent, limit }: { scope: string; spent: number; limit: number }) {
  return (
    <>
      <h2 className="text-[14px] font-medium">Budget reached</h2>
      <p className="mt-1 text-[13px] text-muted-foreground">{scope}</p>
      <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs">
        <div className="flex gap-1.5">
          <dt className="text-muted-foreground">Spent</dt>
          <dd className="font-medium tabular-nums">{inboxReportMoney(spent)}</dd>
        </div>
        <div className="flex gap-1.5">
          <dt className="text-muted-foreground">Limit</dt>
          <dd className="font-medium tabular-nums">{inboxReportMoney(limit)}</dd>
        </div>
      </dl>
    </>
  );
}

/**
 * One inbox item: context line, title, body, links, and the in-place answer (§11.1). `focused`
 * highlights the item a toast's Open went to.
 */
export function InboxEntry({ item, focused = false }: { item: InboxItem; focused?: boolean }) {
  const project = useProject(item.projectId);
  const resolved = item.status !== "open";
  const mirrors = item.kind === "approval" || item.kind === "question";
  const report = inboxReport(item);
  const scope = item.budget?.scopeLabel;
  const attention = report.attention === "none" ? undefined : ATTENTION[report.attention];
  return (
    <article
      id={inboxEntryId(item.id)}
      className={cn(resolved ? "opacity-60" : "animate-rise", focused && FOCUSED_ENTRY)}
      data-kind={item.kind}
      data-focused={focused || undefined}
    >
      <div className="mb-1.5 flex items-center gap-2 text-2xs text-muted-foreground">
        {project && <ProjectTile project={project} />}
        <span>{project?.name ?? "Global"}</span>
        <span className="text-muted-foreground/40">·</span>
        <span>{ago(item.createdAt)}</span>
        {attention && (
          <span
            className={cn("text-3xs font-medium", item.priority === "high" && "text-status-failed")}
          >
            {attention}
          </span>
        )}
        <span className="ml-auto flex items-center gap-2">
          {item.issue && (
            <button
              type="button"
              onClick={() => item.issue && platform.openExternal(item.issue.url)}
              className="flex items-center gap-1 hover:text-foreground"
            >
              <CircleDot className="size-3 text-status-done" />#{item.issue.number}
            </button>
          )}
          {item.pr && (
            <button
              type="button"
              onClick={() => item.pr && platform.openExternal(item.pr.url)}
              className="flex items-center gap-1 hover:text-foreground"
            >
              <GitPullRequest className="size-3 text-status-done" />#{item.pr.number}
            </button>
          )}
          {item.sessionId && (
            <Link
              to="/sessions/$sessionId"
              params={{ sessionId: item.sessionId }}
              className="flex items-center gap-0.5 hover:text-foreground"
            >
              Session <ArrowUpRight className="size-3" />
            </Link>
          )}
        </span>
      </div>
      {mirrors && !resolved ? (
        <MirroredRequest item={item} />
      ) : item.kind === "triage" ? (
        <TriageCard item={item} />
      ) : factoryInboxKind(item) ? (
        <FactoryInboxCard item={item} />
      ) : (
        <div className="rounded-xl border border-border bg-card px-4 py-3">
          {scope && report.cost ? (
            <BudgetReport scope={scope} spent={report.cost.spentUsd} limit={report.cost.limitUsd} />
          ) : (
            <h2 className="text-[14px] font-medium">{item.title}</h2>
          )}
          {item.body &&
            // Changed setup commands come as a code block to read before allowing them, and a
            // factory's decision with its question and reasons marked; other bodies keep their
            // line breaks (a changed automation's diff, a PM's change list).
            (item.kind === "setup_change" || item.id.startsWith(FACTORY_DECISION_INBOX_PREFIX) ? (
              <div className="mt-2 text-[13px]">
                <Markdown>{item.body}</Markdown>
              </div>
            ) : (
              <p className="mt-1 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-muted-foreground">
                {item.body}
              </p>
            ))}
          {item.kind === "pr_review" && !resolved && <PrReviewStatus item={item} />}
          {item.kind === "budget_stop" &&
            !resolved &&
            item.budget?.held &&
            totalBudgetHeld(item.budget.held) > 0 && (
              <p className="mt-1.5 text-2xs font-medium text-muted-foreground">
                {formatHeldCounts(item.budget.held)}
              </p>
            )}
          {!resolved && (
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              <InboxActions item={item} />
            </div>
          )}
          {resolved && pmDismissalReason(item) !== null && (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-2xs text-status-done">
              <span>
                Dismissed by the project manager {item.resolvedAt ? ago(item.resolvedAt) : ""} ·{" "}
                {pmDismissalReason(item)}
              </span>
              <PmRestore item={item} />
            </div>
          )}
          {resolved && pmDismissalReason(item) === null && (
            <p className="mt-2 text-2xs text-status-done">
              Resolved {item.resolvedAt ? ago(item.resolvedAt) : ""}
              {settledNote(item) && ` · ${settledNote(item)}`}
              {item.integration?.receiptUrl && (
                <button
                  type="button"
                  className="ml-2 underline"
                  onClick={() => {
                    if (item.integration?.receiptUrl)
                      platform.openExternal(item.integration.receiptUrl);
                  }}
                >
                  Open comment
                </button>
              )}
            </p>
          )}
        </div>
      )}
    </article>
  );
}

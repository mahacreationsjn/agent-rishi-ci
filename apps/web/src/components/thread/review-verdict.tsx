import type { ReviewFinding, Session } from "@agent-rishi/contracts";
import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { CircleCheck, CircleDot, CircleX, Loader2, Send } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useClient } from "@/lib/api";
import { plural } from "@/lib/format";
import { formatBudgetHolds } from "@/lib/held-text";
import { useSessionLookup } from "@/lib/queries";
import { cn } from "@/lib/utils";

function Finding({ finding }: { finding: ReviewFinding }) {
  const place = finding.path && `${finding.path}${finding.line ? `:${finding.line}` : ""}`;
  return (
    <li className="flex gap-2 text-xs">
      {finding.blocking ? (
        <CircleX className="mt-0.5 size-3.5 shrink-0 text-status-failed" aria-hidden />
      ) : (
        <CircleDot className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      )}
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-baseline gap-x-2 text-2xs text-muted-foreground">
          <span className={cn(finding.blocking && "font-medium text-status-failed")}>
            {finding.blocking ? "Blocking" : "Can wait"}
          </span>
          {place && (
            <code className="min-w-0 font-mono text-[11.5px] break-all text-foreground">
              {place}
            </code>
          )}
        </p>
        <p className="mt-0.5 whitespace-pre-wrap">{finding.problem}</p>
      </div>
    </li>
  );
}

/**
 * The verdict of a review session (§9 Reviewing a session), under its transcript: what the
 * reviewer decided, its findings, and "Send findings", which passes them to the session it
 * reviewed as a message. Once per verdict; a later verdict can be sent again.
 */
export function ReviewVerdict({ session }: { session: Session }) {
  const client = useClient();
  const navigate = useNavigate();
  const review = session.result?.review;
  const sourceId = session.forkedFrom?.sessionId ?? "";
  const { session: source, loading } = useSessionLookup(sourceId);
  const send = useMutation({
    mutationFn: () => client.sendReview(session.id),
    onSuccess: ({ status, heldBy }) =>
      toast.success(status === "queued" ? "Findings queued" : "Findings sent", {
        description:
          formatBudgetHolds(heldBy) ??
          (status === "queued"
            ? "The session gets them after its running turn."
            : "The session is working on them."),
        action: {
          label: "Open session",
          onClick: () =>
            void navigate({ to: "/sessions/$sessionId", params: { sessionId: sourceId } }),
        },
      }),
    onError: (e) => toast.error("Couldn't send the findings", { description: e.message }),
  });
  if (!review) return null;
  const approved = review.verdict === "approve";
  const gone = !loading && (!source || Boolean(source.archivedAt));
  const n = review.findings.length;
  return (
    <section
      aria-label="Review verdict"
      data-testid="review-verdict"
      className={cn(
        "mt-6 rounded-xl border px-4 py-3",
        approved
          ? "border-status-done/25 bg-status-done/[0.04]"
          : "border-status-failed/25 bg-status-failed/[0.04]",
      )}
    >
      <h3 className="flex items-center gap-2 text-sm font-medium">
        {approved ? (
          <CircleCheck className="size-4 shrink-0 text-status-done" aria-hidden />
        ) : (
          <CircleX className="size-4 shrink-0 text-status-failed" aria-hidden />
        )}
        {approved ? "Approved" : "Changes requested"}
        {n > 0 && (
          <span className="text-xs font-normal text-muted-foreground">{plural(n, "finding")}</span>
        )}
      </h3>
      {session.result?.summary && (
        <p className="mt-1 text-xs text-muted-foreground">{session.result.summary}</p>
      )}
      {n > 0 && (
        <>
          <ul className="mt-3 flex flex-col gap-2.5">
            {review.findings.map((finding, i) => (
              // Findings can repeat; their place in the verdict is stable.
              // biome-ignore lint/suspicious/noArrayIndexKey: the order never changes
              <Finding key={i} finding={finding} />
            ))}
          </ul>
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <Button
              size="sm"
              variant={approved ? "outline" : "default"}
              disabled={send.isPending || Boolean(review.sentAt) || gone}
              onClick={() => send.mutate()}
            >
              {send.isPending ? <Loader2 className="animate-spin" aria-hidden /> : <Send />}
              {review.sentAt ? "Findings sent" : "Send findings to the author"}
            </Button>
            <span className="text-2xs text-muted-foreground">
              {gone
                ? "The reviewed session is archived."
                : review.sentAt
                  ? "It was asked to check each one and fix what is right."
                  : "It is asked to check each one and fix what is right."}
            </span>
          </div>
        </>
      )}
    </section>
  );
}

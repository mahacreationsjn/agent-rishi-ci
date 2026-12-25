import { type FollowupSuggestion, rolledBackTurns } from "@agent-rishi/contracts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import { useMemo } from "react";
import { EmptyState } from "@/components/common/bits";
import { SessionComposer } from "@/components/composer/composer";
import { ArchivedRoleNotice, isArchivedRole } from "@/components/orchestration/start-fresh";
import { Skeleton } from "@/components/ui/skeleton";
import { useClient } from "@/lib/api";
import { formatBudgetHolds } from "@/lib/held-text";
import {
  useEarlierTurns,
  useProjectArchived,
  useSession,
  useSessionLookup,
  useSnapshotData,
  useTranscript,
} from "@/lib/queries";
import { checksRunning, subagentsWorking } from "@/lib/transcript/checks";
import { activeTurn } from "@/lib/transcript/reducer";
import { latestFollowups } from "@/lib/transcript/timeline";
import { cn } from "@/lib/utils";
import { visibleText } from "@/lib/visible-text";
import { useComposerStore } from "@/stores/composer";
import { useNewSessionStore } from "@/stores/new-session";
import { FirstMessage } from "./first-message";
import { McpNotice } from "./mcp-notice";
import { QueuedMessages } from "./queued-messages";
import { ReviewVerdict } from "./review-verdict";
import { RouteNotice } from "./route-notice";
import { ThreadHeader } from "./thread-header";
import { Transcript } from "./transcript";

/** Follow-up chips above the composer after a turn completes (§7.5). */
function FollowupChips({
  sessionId,
  suggestions,
}: {
  sessionId: string;
  suggestions: FollowupSuggestion[];
}) {
  const client = useClient();
  // Sent as the user's own words, so only where the chip shows all of them, and never to a PM or
  // the orchestrator: what the user says to those lets work in that nobody else may start.
  const agent = useSession(sessionId)?.role === "agent";
  const sendOnClick = useSnapshotData((s) => s.settings.followups.sendOnClick, false) && agent;
  const setText = useComposerStore((s) => s.setText);
  const focus = useComposerStore((s) => s.focus);
  const send = useMutation({
    mutationFn: (prompt: string) => client.sendMessage(sessionId, { text: prompt }, "send"),
  });
  return (
    <div className="mx-auto flex w-full max-w-[46rem] flex-wrap items-center gap-1.5 px-6 pb-2">
      <Sparkles className="mr-0.5 size-3.5 text-primary" />
      {suggestions.map((s) => (
        <button
          key={s.prompt}
          type="button"
          title={s.prompt}
          onClick={() => {
            if (sendOnClick) send.mutate(s.prompt);
            else {
              setText(sessionId, s.prompt);
              focus();
            }
          }}
          className={cn(
            sendOnClick
              ? "max-w-full rounded-2xl py-1 text-left wrap-break-word"
              : "h-7 max-w-64 truncate rounded-full",
            "border border-border bg-card/70 px-3 text-xs text-muted-foreground shadow-xs transition-colors hover:border-primary/40 hover:bg-primary/[0.06] hover:text-foreground",
          )}
        >
          {sendOnClick ? visibleText(s.prompt).text : (s.label ?? s.prompt)}
        </button>
      ))}
    </div>
  );
}

function TranscriptSkeleton() {
  return (
    <div className="mx-auto w-full max-w-[46rem] space-y-5 px-6 pt-8">
      <Skeleton className="ml-auto h-10 w-2/3 rounded-2xl" />
      <Skeleton className="h-4 w-1/2" />
      <Skeleton className="h-4 w-5/6" />
      <Skeleton className="h-24 w-full rounded-xl" />
    </div>
  );
}

/**
 * The centre column for a session: header, transcript, follow-ups and composer.
 * `focusItemId` opens the transcript at that item instead of the end.
 */
export function ThreadView({
  sessionId,
  empty,
  focusItemId,
}: {
  sessionId: string;
  empty?: React.ReactNode;
  focusItemId?: string;
}) {
  // An older archived session isn't in the snapshot: it is fetched by id.
  const { session, loading } = useSessionLookup(sessionId);
  // The latest turns, reaching back to the item it opens at; earlier ones load on scroll.
  const { transcript, isLoading, error } = useTranscript(sessionId, { item: focusItemId });
  const earlier = useEarlierTurns(sessionId);
  const threadId = transcript?.rootThreadId ?? session?.rootThreadId ?? null;
  const turnRunning = Boolean(transcript && threadId && activeTurn(transcript, threadId));
  const roleRunning = session?.role !== "agent" && session?.status === "running";
  const running = turnRunning || roleRunning;
  const checking = Boolean(transcript && threadId && checksRunning(transcript, threadId));
  const background =
    !running &&
    session?.status === "idle" &&
    Boolean(transcript && threadId && subagentsWorking(transcript, threadId));
  const followups = useMemo(
    () =>
      transcript && threadId
        ? latestFollowups(transcript, threadId, rolledBackTurns(session))
        : null,
    [transcript, threadId, session],
  );
  const hasItems = Boolean(
    transcript && threadId && (transcript.threads[threadId]?.itemIds.length ?? 0) > 0,
  );
  // Sent from the New session draft: shown until the transcript has the turn.
  const firstMessage = useNewSessionStore((s) => s.firstMessages[sessionId]);
  // An archived project's sessions are read-only: no follow-ups to send.
  const archived = useProjectArchived(session?.projectId);
  const client = useClient();
  const detail = useQuery({
    queryKey: ["session-detail", sessionId],
    queryFn: () => client.getSessionDetail(sessionId),
    enabled: session?.status === "queued",
    staleTime: 10_000,
  });
  const startMeta = detail.data?.startMeta;
  const startHoldText =
    session?.status === "queued"
      ? startMeta?.uncertain
        ? "Couldn't tell whether it ran"
        : formatBudgetHolds(startMeta?.heldBy)
      : null;

  if (!session) {
    // Just started from the draft and not in the snapshot yet: its realtime event is on the way.
    if (firstMessage) {
      return (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="h-12 shrink-0 border-b border-border" />
          <FirstMessage input={firstMessage} status="starting" />
        </div>
      );
    }
    if (loading) {
      return (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="h-12 shrink-0 border-b border-border" />
          <TranscriptSkeleton />
        </div>
      );
    }
    return (
      <EmptyState icon={<Sparkles />} title="Session not found" className="flex-1">
        It may have been archived.
      </EmptyState>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ThreadHeader session={session} running={running} />
      <McpNotice session={session} />
      <RouteNotice session={session} />
      {startHoldText && (
        <div
          role="status"
          className="border-b border-border bg-accent/30 px-4 py-2 text-2xs font-medium text-status-waiting"
          data-testid="start-hold-notice"
        >
          {startHoldText}
        </div>
      )}
      {error ? (
        <EmptyState icon={<Sparkles />} title="Couldn't load this session" className="flex-1">
          {error.message}
        </EmptyState>
      ) : hasItems && transcript && threadId ? (
        <Transcript
          transcript={transcript}
          threadId={threadId}
          sessionId={sessionId}
          focusItemId={focusItemId}
          earlier={earlier}
          footer={session.result?.review && <ReviewVerdict session={session} />}
        />
      ) : firstMessage ? (
        <FirstMessage input={firstMessage} status={session.status} startMeta={startMeta} />
      ) : isLoading || !transcript || !threadId ? (
        <div className="flex-1">
          <TranscriptSkeleton />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">{empty}</div>
      )}
      {isArchivedRole(session) ? (
        // A newer session holds the role: this conversation is read-only (§8.1).
        <ArchivedRoleNotice session={session} />
      ) : (
        <>
          {followups && !running && !archived && (
            <FollowupChips sessionId={sessionId} suggestions={followups} />
          )}
          <QueuedMessages session={session} running={running} progressSequence={transcript?.seq} />
          <SessionComposer session={session} running={running} stoppable={checking || background} />
        </>
      )}
    </div>
  );
}

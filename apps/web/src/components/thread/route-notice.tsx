import { routeNotice, type Session } from "@agent-rishi/contracts";
import { useQuery } from "@tanstack/react-query";
import { Route, X } from "lucide-react";
import { useState } from "react";
import { useClient } from "@/lib/api";

/**
 * Below the thread header: why a session started on the choice it did, when routing
 * (`docs/foundation.md` §6) passed earlier choices of its role's list over ("Started on Codex
 * (gpt-x): Claude Code sign-in is at its usage limit until 14:00"). Kept with the session's start,
 * so it stays after a restart; closed for this view.
 */
export function RouteNotice({ session }: { session: Session }) {
  const client = useClient();
  const [closed, setClosed] = useState(false);
  const detail = useQuery({
    queryKey: ["session-detail", session.id],
    queryFn: () => client.getSessionDetail(session.id),
    staleTime: 60_000,
  });
  const route = detail.data?.startMeta?.routing;
  const text = route ? routeNotice(route, (iso) => new Date(iso).toLocaleString()) : null;
  if (!text || closed) return null;
  return (
    <div
      role="status"
      className="flex items-start gap-2 border-b border-border bg-accent/30 px-4 py-2 text-2xs text-muted-foreground"
      data-testid="route-notice"
    >
      <Route className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">{text}</span>
      <button
        type="button"
        aria-label="Close"
        className="shrink-0 opacity-70 hover:opacity-100"
        onClick={() => setClosed(true)}
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}

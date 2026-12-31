import { canStayOnModel, type InboxItem } from "@agent-rishi/contracts";
import { useMutation } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useClient } from "@/lib/api";
import { useSnapshotData } from "@/lib/queries";

/**
 * Action buttons for a newest-model Inbox notice (`item.modelUpdate`).
 *
 * - **Switch to `<new>`** appears when the update is offer-only (API-key connection/billing or
 *   cost escalation).
 * - **Stay on `<old>`** appears only while the provider still lists `<old>` as its own id; when
 *   only an alias pointing at the new model is listed (or `<old>` is gone), the button is hidden
 *   and the reason is shown instead.
 */
export function NewestModelActions({
  item,
  busy,
  dismissButton,
}: {
  item: InboxItem;
  busy: boolean;
  dismissButton: ReactNode;
}) {
  const client = useClient();
  const providers = useSnapshotData((s) => s.runner.providers, []);
  const update = item.modelUpdate;

  const act = useMutation({
    mutationFn: (action: "stay" | "switch") => client.respondNewestModel(item.id, { action }),
    onError: (e: Error) =>
      toast.error("Couldn't update the role's model", { description: e.message }),
    onSuccess: (_res, action) => {
      toast.success(
        action === "stay"
          ? `Staying on ${update?.fromModel ?? "the earlier model"}`
          : `Switched to ${update?.toModel ?? "the newer model"}`,
      );
    },
  });

  if (!update) return dismissButton;

  // Prefer live local list when known; fall back to server-computed verdict (e.g. remote targets).
  const liveProvider =
    update.targetKey === "local" ? providers.find((p) => p.id === update.provider) : undefined;
  const stay = liveProvider
    ? canStayOnModel(liveProvider.models, update.fromModel, update.toModel)
    : update.canStay
      ? ({ canStay: true } as const)
      : ({
          canStay: false,
          reason:
            update.cannotStayReason ??
            `Your provider no longer lists ${update.fromModel ?? "the earlier model"}.`,
        } as const);

  const pending = busy || act.isPending;

  return (
    <>
      {update.mode === "offered" && (
        <Button size="sm" onClick={() => act.mutate("switch")} disabled={pending}>
          {act.isPending ? "Updating…" : `Switch to ${update.toModel}`}
        </Button>
      )}
      {stay.canStay && update.fromModel ? (
        <Button size="sm" variant="outline" onClick={() => act.mutate("stay")} disabled={pending}>
          Stay on {update.fromModel}
        </Button>
      ) : (
        <span className="text-2xs text-muted-foreground" data-testid="cannot-stay-reason">
          {stay.reason}
        </span>
      )}
      {dismissButton}
    </>
  );
}

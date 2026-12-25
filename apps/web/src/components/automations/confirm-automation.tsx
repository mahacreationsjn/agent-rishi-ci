import type { AutomationListItem, AutonomyLevel } from "@agent-rishi/contracts";
import { AlertTriangle } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { visibleText } from "@/lib/visible-text";
import { actionText } from "./action-editor";
import { OriginBadges } from "./detail-actions";
import { LevelBadge, namedLevel } from "./level";
import { describeTrigger } from "./meta";

/** What the user is about to say yes to, from a list that shows only a name (§10). */
export function ConfirmAutomation({
  item,
  enable,
  fallback,
  onCancel,
  onConfirm,
}: {
  item: AutomationListItem | null;
  /** Switch it on (or else run it now). */
  enable: boolean;
  fallback: AutonomyLevel;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (!item) return null;
  const a = item.automation;
  const level = namedLevel(a.action);
  const agent =
    a.action.type === "start_session"
      ? a.action
      : a.action.type === "triage"
        ? a.action.policy
        : undefined;
  const { text } = visibleText(actionText(a.action));
  return (
    <AlertDialog open onOpenChange={(open) => !open && onCancel()}>
      <AlertDialogContent className="sm:max-w-xl" data-testid="confirm-automation">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {enable ? `Switch on ${a.name}?` : `Run ${a.name} now?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {enable
              ? "It then runs by itself, with these permissions and this prompt."
              : "It runs once, with these permissions and this prompt."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <LevelBadge
              level={level}
              fallback={fallback}
              varies={a.target.type === "all_projects" && enable}
            />
            <span>{describeTrigger(a.trigger)}</span>
            <span>
              {[agent?.provider ?? "Default agent", agent?.model].filter(Boolean).join(" · ")}
            </span>
            <OriginBadges item={item} />
          </div>
          {(level ?? fallback) === "full" && (
            <p className="flex items-start gap-1.5 text-status-waiting">
              <AlertTriangle className="mt-px size-3.5 shrink-0" />
              Full never asks before acting, even unattended.
            </p>
          )}
          <pre className="max-h-64 overflow-auto rounded-lg border border-border bg-surface px-3 py-2 font-mono text-2xs whitespace-pre-wrap scroll-thin">
            {text || "No text"}
          </pre>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>
            {enable ? "Switch on" : "Run now"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Asking first, for the switches and Run buttons of a list. */
export interface AskedAutomation {
  item: AutomationListItem;
  enable: boolean;
}

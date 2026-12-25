import type { AutomationImportPreviewItem, AutonomyLevel } from "@agent-rishi/contracts";
import { AlertTriangle } from "lucide-react";
import { cn } from "@/lib/utils";
import { visibleText } from "@/lib/visible-text";
import { LevelBadge, namedLevel, startsSessions } from "./level";
import { describeTrigger, OVERLAP_LABEL } from "./meta";

/** The agent line of a preview: provider and model, or the default agent. */
function agentLine(item: AutomationImportPreviewItem): string {
  const a = item.automation?.action;
  if (!a) return "";
  if (a.type === "message_pm") return "Messages the PM";
  if (a.type === "triage")
    return ["PM triage", a.policy?.provider, a.policy?.model].filter(Boolean).join(" · ");
  return [a.provider ?? "Default agent", a.model, a.effort && `${a.effort} effort`]
    .filter(Boolean)
    .join(" · ");
}

/** The level a file's sessions would have: its own, or `fallback`; null when it starts none. */
export function previewLevel(
  item: AutomationImportPreviewItem,
  fallback: AutonomyLevel,
): AutonomyLevel | null {
  const action = item.automation?.action;
  return action && startsSessions(action) ? (namedLevel(action) ?? fallback) : null;
}

/** The guards a file sets, in words; none for the usual ones. */
function guardLines(item: AutomationImportPreviewItem): string[] {
  const g = item.automation?.guards;
  if (!g) return [];
  return [
    g.overlapPolicy && g.overlapPolicy !== "skip-if-running" ? OVERLAP_LABEL[g.overlapPolicy] : "",
    g.maxConcurrent && g.maxConcurrent > 1 ? `up to ${g.maxConcurrent} at once` : "",
    g.maxPerDay ? `at most ${g.maxPerDay} a day` : "",
    g.quietHours ? `not between ${g.quietHours.start} and ${g.quietHours.end}` : "",
    g.catchUpMissed ? "catches up missed runs" : "",
  ].filter(Boolean);
}

/** What a file would import, whole: the import is exactly this. */
export function PreviewRow({
  item,
  fallback,
  everywhere,
  checked,
  onCheck,
}: {
  item: AutomationImportPreviewItem;
  /** The default level where it goes. */
  fallback: AutonomyLevel;
  /** It goes to all projects, each with its own default. */
  everywhere: boolean;
  checked: boolean;
  onCheck: (v: boolean) => void;
}) {
  const a = item.automation;
  const action = a?.action;
  const guards = guardLines(item);
  const text =
    action?.type === "start_session"
      ? action.prompt
      : action?.type === "message_pm"
        ? action.message
        : (action?.instructions ?? "");
  return (
    <label
      className={cn(
        "flex gap-3 border-b border-border px-3 py-2.5 last:border-0",
        a ? "cursor-pointer hover:bg-accent/30" : "bg-status-failed/[0.04]",
      )}
      data-testid="import-preview-row"
    >
      <input
        type="checkbox"
        className="mt-1 size-3.5 accent-[var(--primary)]"
        checked={checked}
        disabled={!a}
        onChange={(e) => onCheck(e.target.checked)}
        aria-label={`Import ${a?.name ?? item.fileName}`}
      />
      <span className="min-w-0 flex-1 space-y-1">
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-medium">{a?.name ?? item.fileName}</span>
          <code className="font-mono text-3xs text-muted-foreground">{item.fileName}</code>
        </span>
        {a ? (
          <>
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-muted-foreground">
              <span>{describeTrigger(a.trigger)}</span>
              <span>{agentLine(item)}</span>
              {action && startsSessions(action) && (
                <LevelBadge level={namedLevel(action)} fallback={fallback} varies={everywhere} />
              )}
              {guards.length > 0 && <span>{guards.join(" · ")}</span>}
            </span>
            {text && (
              <span
                className="block max-h-48 overflow-y-auto rounded border border-border/60 bg-surface px-2 py-1.5 font-mono text-3xs leading-relaxed whitespace-pre-wrap text-muted-foreground scroll-thin"
                data-testid="import-prompt"
              >
                {visibleText(text).text}
              </span>
            )}
            {previewLevel(item, fallback) === "full" && (
              <span className="flex items-start gap-1.5 text-2xs text-status-waiting">
                <AlertTriangle className="mt-px size-3.5 shrink-0" />
                Full permissions: it never asks before acting. Check the prompt before you switch it
                on.
              </span>
            )}
          </>
        ) : (
          <span className="block text-2xs text-status-failed">{item.error}</span>
        )}
      </span>
    </label>
  );
}

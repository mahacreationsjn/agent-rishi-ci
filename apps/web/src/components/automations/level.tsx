import type { AutomationListItem, AutonomyLevel } from "@agent-rishi/contracts";
import { AUTONOMY, AUTONOMY_LEVELS } from "@/components/thread/autonomy";
import { useProject, useSnapshotData } from "@/lib/queries";
import { cn } from "@/lib/utils";

type Action = AutomationListItem["automation"]["action"];

/** The level a project's sessions start at when nothing names one: its own, else the global one. */
export function useDefaultLevel(projectId: string | null): AutonomyLevel {
  const global = useSnapshotData<AutonomyLevel>((s) => s.settings.autonomy.default, "auto");
  return useProject(projectId ?? undefined)?.autonomy ?? global;
}

/** The level an automation's own definition names; null when it takes the project's default. */
export function namedLevel(action: Action): AutonomyLevel | null {
  if (action.type === "start_session") return action.autonomy ?? null;
  return action.type === "triage" ? (action.policy?.autonomy ?? null) : null;
}

/** Whether a run starts sessions, which then have a level. */
export const startsSessions = (action: Action) => action.type !== "message_pm";

export const isAbove = (level: AutonomyLevel, other: AutonomyLevel) =>
  AUTONOMY_LEVELS.indexOf(level) > AUTONOMY_LEVELS.indexOf(other);

/**
 * Whether switching it on, or running it, from a list needs a look first: it is somebody else's (a
 * file, the PM, an import), or its sessions get more than the project's do.
 */
export function needsLook(item: AutomationListItem, fallback: AutonomyLevel): boolean {
  const { action, createdBy, source } = item.automation;
  const level = namedLevel(action) ?? fallback;
  const theirs = source === "project_file" || createdBy === "pm" || createdBy === "import";
  return startsSessions(action) && (theirs || level === "full" || isAbove(level, fallback));
}

/** "Full", or "Default (Auto)" for one the definition doesn't name. */
export function LevelBadge({
  level,
  fallback,
  varies = false,
}: {
  level: AutonomyLevel | null;
  fallback: AutonomyLevel;
  /** It runs in every project, and each has its own default. */
  varies?: boolean;
}) {
  const shown = AUTONOMY[level ?? fallback];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1",
        (level ?? fallback) === "full" && "text-status-waiting",
      )}
      title={`Permissions: ${shown.description}`}
      data-testid="level-badge"
    >
      <shown.icon className={cn("size-3", shown.tone)} />
      {level ? shown.label : varies ? "Each project's default" : `Default (${shown.label})`}
    </span>
  );
}

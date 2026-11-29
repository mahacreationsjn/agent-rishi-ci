import type { Connection, ProjectCheck, ProviderInfo } from "@agent-rishi/contracts";
import { supportsReadOnly } from "@/components/thread/autonomy";
import { connectionAllowed, NOT_ALLOWED_NOTE, useModelPolicy } from "@/lib/model-policy";
import { toolCheckSuffix } from "@/lib/model-tool-check";
import { type DraftChoice, pickModel, type ResolvedDraft } from "@/lib/new-session";
import { ChecksToggle } from "./checks-toggle";
import { ModelPicker } from "./model-picker/model-picker";
import { AutonomyPicker, PlanToggle } from "./pickers";
import { ToolCheckWarning } from "./tool-check-warning";
import { WorkspacePicker } from "./workspace-picker";

/**
 * The New session draft's options: the same provider and model picker (provider unlocked, since
 * the session doesn't exist yet), effort, permissions and Plan as a session's composer, kept in
 * the draft until the first send starts the session with them. What is offered follows the
 * provider's capabilities: effort with `reasoningEffort`, Read-only where it is enforced, Plan
 * with `planMode` (elsewhere Plan stays, disabled with the reason, and the draft keeps the choice
 * for a provider that can plan). "Keep going until checks pass" shows when the project has checks
 * (`checks`) and the permissions let the agent fix things. A project folder that isn't a git
 * repository shows where the session runs instead of a worktree (`WorkspacePicker`).
 */
export function DraftOptions({
  providers,
  choice,
  resolved,
  checks,
  projectId,
  projectPath,
  connections,
  onChange,
}: {
  providers: ProviderInfo[];
  /** API-key connections the session may run on instead of a sign-in (verified ones only). */
  connections?: Connection[];
  /** The project's checks a new session would freeze. */
  checks: ProjectCheck[];
  choice: DraftChoice;
  resolved: ResolvedDraft;
  /** The project, whose own model lists the picker shows and refreshes. */
  projectId: string;
  /** The project folder, named where the session runs in it. */
  projectPath: string;
  onChange: (next: DraftChoice) => void;
}) {
  const { provider } = resolved;
  // Only connections and models the model profile allows for agent sessions (§5); the one
  // picked stays, marked, so a choice never vanishes from view. (A hook: before any return.)
  const policy = useModelPolicy();
  const workspace = resolved.workspace === "repo_root" && <WorkspacePicker path={projectPath} />;
  if (!provider) {
    return (
      <>
        {workspace}
        <span className="px-2 text-xs text-muted-foreground">No agent provider ready</span>
      </>
    );
  }
  const allowed = (c: Connection, model: string) => connectionAllowed(policy, c.id, model);
  const verified = (connections ?? []).filter(
    (c) =>
      c.level === "verified" &&
      (c.models.some((m) => allowed(c, m.id)) || c.id === resolved.connection?.id),
  );
  const active = resolved.connection
    ? verified.find((c) => c.id === resolved.connection?.id)
    : undefined;
  // A picked connection that can't be used now stays picked, and says why, until another
  // choice is made: the draft never moves to a sign-in on its own.
  const waiting = resolved.connectionUnavailable && choice.connection ? choice.connection : null;
  const waitingListed = waiting && verified.some((c) => c.id === waiting.id);
  return (
    <>
      {workspace}
      {(verified.length > 0 || waiting) && (
        <select
          aria-label="Run on"
          title="Run on a CLI's own sign-in, or on an API-key connection"
          className="h-7 max-w-40 rounded-md border border-border bg-background px-1.5 text-xs"
          value={active?.id ?? waiting?.id ?? ""}
          onChange={(e) => {
            const picked = verified.find((c) => c.id === e.target.value);
            // The first allowed model that passed the tool-call check, else the first allowed.
            const usable = picked?.models.filter((m) => allowed(picked, m.id)) ?? [];
            const model = (usable.find((m) => m.toolCheck?.result === "passed") ?? usable[0])?.id;
            onChange({ ...choice, connection: picked && model ? { id: picked.id, model } : null });
          }}
        >
          <option value="">CLI sign-in</option>
          {waiting && !waitingListed && (
            <option value={waiting.id} disabled>
              Picked connection (unavailable)
            </option>
          )}
          {verified.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      )}
      {resolved.connectionUnavailable && (
        <span role="status" className="px-1 text-xs text-destructive">
          {resolved.connectionUnavailable}
        </span>
      )}
      {active && resolved.connection ? (
        <select
          aria-label="Connection model"
          className="h-7 max-w-56 rounded-md border border-border bg-background px-1.5 font-mono text-xs"
          value={resolved.connection.model}
          onChange={(e) =>
            onChange({ ...choice, connection: { id: active.id, model: e.target.value } })
          }
        >
          {active.models
            .filter((m) => allowed(active, m.id) || m.id === resolved.connection?.model)
            .map((m) => (
              <option key={m.id} value={m.id}>
                {m.id}
                {allowed(active, m.id)
                  ? toolCheckSuffix(m.toolCheck)
                  : ` (${NOT_ALLOWED_NOTE.toLowerCase()})`}
              </option>
            ))}
        </select>
      ) : null}
      {active && resolved.connection && (
        <ToolCheckWarning model={active.models.find((m) => m.id === resolved.connection?.model)} />
      )}
      {active && resolved.connection ? null : (
        <ModelPicker
          providers={providers}
          projectId={projectId}
          // The resolved choice, defaults included: what the first send starts.
          value={{ provider: provider.id, model: resolved.model, effort: resolved.effort }}
          shortcut
          onChange={(next) => onChange(pickModel(choice, next))}
        />
      )}
      {resolved.routed && (
        <span
          className="px-1 text-2xs text-muted-foreground"
          title="Nothing picked: the session takes the first usable model of the agents' routing list (Settings › Providers). Pick a model to choose one yourself."
          data-testid="draft-routed"
        >
          Routed
        </span>
      )}
      <AutonomyPicker
        value={resolved.autonomy}
        heading="Permissions for the new session"
        readOnlySupported={supportsReadOnly(provider)}
        onChange={(autonomy) => onChange({ ...choice, autonomy })}
      />
      <PlanToggle
        value={resolved.planMode}
        unavailable={
          provider.capabilities.planMode
            ? undefined
            : { provider: provider.displayName, wasOn: choice.planMode, canSwitch: true }
        }
        onChange={(planMode) => onChange({ ...choice, planMode })}
      />
      {checks.length > 0 && resolved.autonomy !== "read_only" && (
        <ChecksToggle
          checks={checks}
          value={{ untilPass: resolved.untilChecksPass, maxRounds: resolved.checkRounds }}
          onChange={(next) =>
            onChange({ ...choice, untilChecksPass: next.untilPass, checkRounds: next.maxRounds })
          }
        />
      )}
    </>
  );
}

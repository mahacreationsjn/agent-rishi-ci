import type { AutonomyLevel, ProviderInfo, Role, Session } from "@agent-rishi/contracts";
import { conflict } from "../errors";
import type { RunnerPort } from "../runner-port";

/**
 * Why a session cannot use a permission level on a provider, or null when it can. The
 * `read_only` level needs a provider that enforces it natively (`capabilities.readOnly`,
 * §11.2); read-only roles (orchestrator, PMs) are read-only on every provider. An unknown
 * provider (the runner is not connected yet) is let through: the provider refuses at start.
 */
export function readOnlyUnsupported(
  role: Role,
  level: AutonomyLevel,
  provider: ProviderInfo | undefined,
): string | null {
  if (level !== "read_only" || role !== "agent" || !provider) return null;
  if (provider.capabilities.readOnly) return null;
  return `${provider.displayName} cannot run sessions with read-only permissions`;
}

/**
 * Why a session cannot use plan mode, or null when it can: agent sessions only, on a provider
 * that reports `capabilities.planMode` (never decided by provider id). An unknown provider
 * (the runner is not connected yet) is let through, as for `read_only`.
 */
export function planModeUnsupported(role: Role, provider: ProviderInfo | undefined): string | null {
  if (role !== "agent") return "Only agent sessions have plan mode";
  if (!provider || provider.capabilities.planMode) return null;
  return `${provider.displayName} has no plan mode`;
}

/**
 * Refuse to open a session at a level its provider can't hold. Asked when it is made too, but then
 * the runner may not have said yet what its providers can do.
 */
export function assertPermissionsSupported(runner: RunnerPort, session: Session): void {
  const provider = runner.providers().find((p) => p.id === session.provider);
  const problem =
    readOnlyUnsupported(session.role, session.autonomy, provider) ??
    (session.planMode ? planModeUnsupported(session.role, provider) : null);
  if (problem) throw conflict(problem, "unsupported");
}

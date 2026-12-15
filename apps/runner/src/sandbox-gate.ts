import type { OsSandbox } from "@agent-rishi/contracts";
import { osSandboxProblem, type ProviderAdapter } from "@agent-rishi/providers";
import { CommandError } from "./errors";

/**
 * Refuse work that asks for an OS sandbox (§11.2) this machine, or the provider it runs, can't
 * give it: it never runs without one instead. `adapter` is only there for an agent's session.
 */
export function assertSandbox(
  sandbox: OsSandbox | undefined,
  adapter?: Pick<ProviderAdapter, "id" | "capabilities">,
  problemOf: () => string | null = osSandboxProblem,
): void {
  if (!sandbox) return;
  if (adapter && adapter.capabilities().osSandbox !== true) {
    throw new CommandError(
      "sandbox_unsupported",
      `This project runs its agents in an OS sandbox, and ${adapter.id} can't work in one. Pick another provider, or turn the sandbox off for the project in Settings.`,
    );
  }
  const problem = problemOf();
  if (problem) {
    throw new CommandError(
      "sandbox_unavailable",
      `This project runs its agents in an OS sandbox, and this computer has none. ${problem}. Or turn the sandbox off for the project in Settings.`,
    );
  }
}

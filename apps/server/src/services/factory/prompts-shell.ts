import type { ProviderCapabilities } from "@agent-rishi/contracts";
import { NON_INTERACTIVE_COMMANDS } from "./prompts-work";

/** Shell syntax and sandbox-network facts relevant to factory briefs (#211). */
export interface CommandEnv {
  /** Known shell dialect for the session's primary command tool (`posix`, `powershell`, `cmd`). */
  shell?: ProviderCapabilities["shell"];
  /** Runner OS (`process.platform`, e.g. `win32`, `linux`, `darwin`). */
  platform?: string;
  /** True when the provider's sandbox starts without network access under `auto`. */
  sandboxNoNetwork?: boolean;
}

/** Extract shell and sandbox-network facts from provider capabilities and runner platform. */
export function commandEnvOf(
  capabilities: ProviderCapabilities | null | undefined,
  platform?: string,
): CommandEnv | null {
  const shell = capabilities?.shell;
  const sandboxNoNetwork = capabilities?.sandboxNoNetwork;
  if (shell === undefined && sandboxNoNetwork === undefined && !platform) return null;
  return {
    ...(shell !== undefined ? { shell } : {}),
    ...(platform ? { platform } : {}),
    ...(sandboxNoNetwork !== undefined ? { sandboxNoNetwork } : {}),
  };
}

/** Effective shell syntax for a brief: explicit provider capability wins over runner platform. */
export function effectiveShell(env?: CommandEnv | null): "posix" | "powershell" | "cmd" {
  if (env?.shell) return env.shell;
  if (env?.platform === "win32") return "powershell";
  return "posix";
}

/** Non-interactive pnpm reinstall command in the spelling of the session's shell (#211). */
export function reinstallCommand(env?: CommandEnv | null): string {
  switch (effectiveShell(env)) {
    case "powershell":
      return "`$env:CI='true'; pnpm.cmd install --frozen-lockfile --config.confirm-modules-purge=false`";
    case "cmd":
      return "`set CI=true && pnpm.cmd install --frozen-lockfile --config.confirm-modules-purge=false`";
    case "posix":
      return "`CI=true pnpm install --frozen-lockfile --config.confirm-modules-purge=false`";
  }
}

/** How a reviewer repairs a broken install before testing (pnpm projects, non-interactive). */
export const REINSTALL = reinstallCommand();

/** Nothing can answer a prompt in an agent's shell, so a command that asks one never ends. */
export function nonInteractiveCommands(env?: CommandEnv | null): string {
  switch (effectiveShell(env)) {
    case "powershell":
      return "Run installs and other commands non-interactively: nothing can answer a prompt in your shell. If a command waits on a prompt (such as \"Proceed? (Y/n)\"), stop it and rerun it non-interactively (with `$env:CI='true'`, `--yes` or the tool's own flag); don't wait for it.";
    case "cmd":
      return "Run installs and other commands non-interactively: nothing can answer a prompt in your shell. If a command waits on a prompt (such as \"Proceed? (Y/n)\"), stop it and rerun it non-interactively (with `set CI=true`, `--yes` or the tool's own flag); don't wait for it.";
    case "posix":
      return NON_INTERACTIVE_COMMANDS;
  }
}

/** One-sentence note when the agent's sandbox starts without network access (#211). */
export function sandboxNetworkNote(env?: CommandEnv | null): string {
  if (!env?.sandboxNoNetwork) return "";
  return "Your sandbox starts without network access: installs need it, so ask for network access with the command at once, and rerun any command that fails on the network the same way (Agent Rishi's policy still decides).";
}

/**
 * The reviewer's rules for testing (#206): CI on the PR's head is the authority for the full
 * suite, and the reviewer's own environment is never a reason to request changes.
 */
export function ciIsAuthoritative(commandEnv?: CommandEnv | null): string {
  const network = sandboxNetworkNote(commandEnv);
  return [
    "CI on the pull request's head is the authority for the full test suite: it runs the suite on a clean machine, and green CI there means the suite passes, also for an acceptance criterion that asks for it.",
    `A broken local environment (missing or corrupted dependencies, a module that won't load, timeouts under load) is an environment problem, not a defect of the pull request. Before testing, reinstall the dependencies cleanly and non-interactively (for pnpm: ${reinstallCommand(commandEnv)}) rather than giving up, then run what you can (typecheck, lint, the focused tests).${network ? ` ${network}` : ""}`,
    "Never request changes only because local verification couldn't run: approve when the code is right and CI is green, and say in the summary which local checks couldn't run and why. `request_changes` needs a cause in the pull request: a defect, a criterion not met, or red CI. If your environment is the only thing in your way, set `blockers: \"environment\"`, and the factory gives you the CI result instead of sending it to the author.",
    "Red CI whose failing checks also fail on the default branch (CI there is red too) isn't caused by the pull request, so it is no cause on its own: the factory holds the merge until the default branch is green and runs the pull request's CI again.",
  ].join("\n");
}

export const CI_IS_AUTHORITATIVE = ciIsAuthoritative();

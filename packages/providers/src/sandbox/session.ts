import { join } from "node:path";
import type { SessionOptions } from "@agent-rishi/contracts";
import { ProviderSessionError } from "../adapter";
import { guardPluginDir } from "../opencode/plugin";
import type { ResolvedCommand } from "../util/exec";
import { isHidden, type Mount, type SandboxSpec, sandboxMounts } from "./mounts";

/**
 * The sandbox a session's agent runs in (`SessionOptions.sandbox`, §11.2), or undefined when it
 * runs without one. Of Agent Rishi's folder the agent sees its own worktree and artifacts, and
 * the settings its adapter wrote for it.
 */
export function sandboxSpec(provider: string, opts: SessionOptions): SandboxSpec | undefined {
  if (!opts.sandbox) return undefined;
  const home = opts.agentRishiHome;
  return {
    cwd: opts.cwd,
    provider,
    hide: opts.sandbox.hide,
    env: { ...process.env, ...opts.env },
    writable: [
      ...opts.additionalDirectories,
      ...(opts.artifactsDir ? [opts.artifactsDir] : []),
      ...(home ? [join(home, "connection-homes", opts.sessionId)] : []),
    ],
    readable: [
      ...(home ? [join(home, "gemini")] : []),
      // In the user's temp folder, which the sandbox has its own in place of.
      ...(provider === "opencode" ? [guardPluginDir()] : []),
    ],
    ...(home ? { agentRishiHome: home } : {}),
  };
}

/**
 * `command`, marked to run in the session's sandbox when it has one (`spawnResolved`). Refused
 * when the program itself is in a hidden folder, above all a Windows one that WSL finds on PATH.
 */
export function withSandbox(
  command: ResolvedCommand,
  provider: string,
  opts: SessionOptions,
): ResolvedCommand {
  const sandbox = sandboxSpec(provider, opts);
  if (!sandbox) return command;
  const program = command.kind === "node-script" ? command.script : command.path;
  let mounts: Mount[];
  try {
    mounts = sandboxMounts(sandbox);
  } catch (error) {
    throw new ProviderSessionError("sandbox_unsupported", (error as Error).message, "setup");
  }
  if (isHidden(mounts, program)) {
    throw new ProviderSessionError(
      "sandbox_unsupported",
      `${program} is in a folder that is hidden in the agent sandbox. Install it in your Linux home (on WSL, not on the Windows side), or turn the sandbox off for the project in Settings.`,
      "setup",
    );
  }
  return { ...command, sandbox };
}

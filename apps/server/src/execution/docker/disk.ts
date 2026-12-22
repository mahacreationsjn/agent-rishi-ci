import type { SandboxRef } from "@agent-rishi/contracts";
import { SANDBOX_HOME } from "./args";

/** How long measuring one volume may take. */
export const MEASURE_S = 100;

/** The id of the image a sandbox runs, which stays when the image's name moves to another. */
export function inspectImageArgs(ref: SandboxRef): string[] {
  return ["container", "inspect", "--format", "{{.Image}}", ref.container];
}

/**
 * Measure a sandbox's volume: `du` in a short container of its own, not in the sandbox, where the
 * agent could stop it. It sees the volume read-only, has no network, and may read every folder.
 */
export function diskUsageArgs(ref: SandboxRef, image: string): string[] {
  return [
    "run",
    "--rm",
    "--user",
    "0:0",
    "--network",
    "none",
    "--memory",
    "256m",
    "--pids-limit",
    "16",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--cap-add",
    "DAC_READ_SEARCH",
    "--security-opt",
    "no-new-privileges",
    "--mount",
    `type=volume,source=${ref.volume},target=${SANDBOX_HOME},readonly`,
    "--entrypoint",
    "timeout",
    image,
    String(MEASURE_S),
    "du",
    "-sk",
    SANDBOX_HOME,
  ];
}

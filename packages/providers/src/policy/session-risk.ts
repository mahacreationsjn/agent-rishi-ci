import type { SessionOptions } from "@agent-rishi/contracts";
import { knownShell } from "./known-shell";
import type { RiskContext } from "./risk";

/** What the classifier needs to know about a session whose agent runs commands in one shell. */
export function sessionRisk(opts: SessionOptions): RiskContext {
  const shell = knownShell({ ...process.env, ...opts.env });
  return { ...sessionPlaces(opts), ...(shell ? { shell } : {}) };
}

/** The same, for an agent whose calls name their shell. */
export function sessionPlaces(opts: SessionOptions): RiskContext {
  return {
    cwd: opts.cwd,
    extraRoots: opts.additionalDirectories,
    ...(opts.ownBranch ? { ownBranch: opts.ownBranch } : {}),
    ...(opts.agentRishiHome ? { agentRishiHome: opts.agentRishiHome } : {}),
    ...(opts.artifactsDir ? { artifactsDir: opts.artifactsDir } : {}),
    ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
  };
}

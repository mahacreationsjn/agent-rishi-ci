import type { Project, Session, StartedBy } from "@agent-rishi/contracts";

/** Who starts factory sessions; `id: "factory"` marks them for limits and the kill switch. */
export const FACTORY_STARTER: StartedBy = { kind: "pm", id: "factory" };

/** A session the factory loop started (builder, reviewer, scout, lens or revert). */
export function isFactorySession(s: Pick<Session, "startedBy">): boolean {
  return s.startedBy.kind === FACTORY_STARTER.kind && s.startedBy.id === FACTORY_STARTER.id;
}

/**
 * Whether a session works with nobody watching it: every agent the factory started, every role of
 * a team (the Planning Team's too), and a dark factory's project manager. It gets its own tools and Agent Rishi's only, never the connectors
 * and servers its CLI brings of the user's (`SessionOptions.ownToolsOnly`).
 */
export function hasOwnToolsOnly(
  project: Pick<Project, "autonomyMode"> | null,
  session: Pick<Session, "startedBy" | "role" | "team">,
): boolean {
  if (isFactorySession(session) || session.team) return true;
  return session.role === "pm" && project?.autonomyMode === "dark_factory";
}

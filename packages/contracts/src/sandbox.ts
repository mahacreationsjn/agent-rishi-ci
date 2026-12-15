import { z } from "zod";

/**
 * Run a project's agents, checks and setup commands in an OS sandbox on this computer (§11.2,
 * `Project.sandboxAgents`): they write only their own folder, and what `hide` names isn't there
 * for them. A runner that can't do it refuses the work (`sandbox_unavailable`), never runs it
 * without one.
 */
export const OsSandbox = z.object({
  /** Folders to hide: the other projects'. */
  hide: z.array(z.string().min(1)).max(2000).default([]),
});
export type OsSandbox = z.infer<typeof OsSandbox>;

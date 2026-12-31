import { z } from "zod";
import { ProjectConfigFile } from "../project-config";
import { WorkspaceFetchStatus } from "./repo-health";

/** Most characters of a failed setup command's output kept in `workspace.prepare` results. */
export const SETUP_TAIL_LIMIT = 2000;

/** Result schema for `workspace.prepare`. */
export const WorkspacePrepareResult = z.object({
  cwd: z.string(),
  branch: z.string().nullable(),
  created: z.boolean(),
  /** Parsed `.agent-rishi/project.json`, when present and valid. */
  config: ProjectConfigFile.nullable().optional(),
  /** Setup commands that ran, in order (stops at the first failure). */
  setup: z
    .array(
      z.object({
        command: z.string(),
        /** Null when the command was killed (timed out) before it exited. */
        exitCode: z.int().nullable(),
        ok: z.boolean(),
        /**
         * The end of a failed command's output (at most `SETUP_TAIL_LIMIT` characters), so
         * the server can tell the agent why setup failed. Absent for commands that succeeded
         * and from older runners.
         */
        outputTail: z.string().max(SETUP_TAIL_LIMIT).optional(),
      }),
    )
    .optional(),
  /**
   * Project setup that matched none of `seenSetups`, so it did not run: its commands, and the
   * last commit that changed `.agent-rishi/project.json` in the workspace (short sha and subject,
   * null when git can't tell). Absent when project setup ran, or there was none.
   */
  heldSetup: z
    .object({
      commands: z.array(z.string()),
      commit: z.string().nullable(),
      subject: z.string().nullable(),
    })
    .optional(),
  /** Outcome of `fetch` when preparing a worktree (`offline` kept the local base). */
  fetchStatus: WorkspaceFetchStatus.optional(),
  /** Human-readable note when `fetchStatus` is `offline`. */
  fetchNote: z.string().optional(),
});
export type WorkspacePrepareResult = z.infer<typeof WorkspacePrepareResult>;

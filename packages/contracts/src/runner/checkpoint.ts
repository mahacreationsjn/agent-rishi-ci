import { z } from "zod";
import { Id } from "../common";

/** Index of a turn checkpoint: 0 is the baseline at session start, n the end of turn n. */
export const CheckpointIndex = z.int().nonnegative();

/** Per-file change summary of a diff. */
export const DiffFileStat = z.object({
  path: z.string(),
  /** Previous path for renames and copies. */
  oldPath: z.string().optional(),
  status: z.enum(["added", "modified", "deleted", "renamed", "copied", "type_changed"]),
  additions: z.int().nonnegative(),
  deletions: z.int().nonnegative(),
  binary: z.boolean(),
});
export type DiffFileStat = z.infer<typeof DiffFileStat>;

/** A checkpoint of a session, and the commit recorded for it: a ref that moved is refused. */
export const RecordedCheckpoint = z.object({
  sessionId: Id,
  index: CheckpointIndex,
  commit: z.string().optional(),
});

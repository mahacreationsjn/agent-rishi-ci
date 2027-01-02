import { z } from "zod";
import { CHECK_OUTPUT_LIMIT } from "../checks";
import { Id } from "../common";
import { RelatedTestRunnerId } from "../factory-related-tests";
import { CHECK_MAX_TIMEOUT_SEC } from "../project-config";
import { OsSandbox } from "../sandbox";

/**
 * Runner commands for server-driven related-test discovery and execution (`tests.related.*`).
 * Share `check.run`'s per-session concurrency lock, sandbox, and `check.cancel` abort signal.
 */
export const RelatedTestsCommands = [
  z.object({
    name: z.literal("tests.related.discover"),
    sessionId: Id,
    cwd: z.string().min(1),
    changedFiles: z.array(z.string().min(1)).max(5_000),
    timeoutMs: z
      .int()
      .positive()
      .max(CHECK_MAX_TIMEOUT_SEC * 1000),
    ciEnv: z.boolean().optional(),
    sandbox: OsSandbox.optional(),
  }),
  z.object({
    name: z.literal("tests.related.run"),
    sessionId: Id,
    cwd: z.string().min(1),
    runner: RelatedTestRunnerId,
    files: z.array(z.string().min(1)).min(1),
    timeoutMs: z
      .int()
      .positive()
      .max(CHECK_MAX_TIMEOUT_SEC * 1000),
    ciEnv: z.boolean().optional(),
    sandbox: OsSandbox.optional(),
  }),
] as const;

export const RelatedTestsCommandResults = {
  "tests.related.discover": z.object({
    runner: RelatedTestRunnerId.nullable(),
    files: z.array(z.string()),
    total: z.int().nonnegative(),
    truncated: z.boolean(),
    timedOut: z.boolean(),
    cancelled: z.boolean(),
    durationMs: z.int().nonnegative(),
    error: z.string().optional(),
  }),
  "tests.related.run": z.object({
    exitCode: z.int().nullable(),
    timedOut: z.boolean(),
    cancelled: z.boolean(),
    durationMs: z.int().nonnegative(),
    output: z.string().max(CHECK_OUTPUT_LIMIT),
    truncated: z.boolean(),
  }),
};

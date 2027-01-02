import { z } from "zod";

/** Default max related test files to run locally when CI exists on the repository. */
export const RELATED_TESTS_DEFAULT_LIMIT = 200;
/** Max time to spend discovering related test files before deferring to CI (2 minutes). */
export const RELATED_TESTS_DISCOVER_TIMEOUT_MS = 2 * 60_000;
/** Max stdout bytes captured while listing related test files (well above CHECK_OUTPUT_LIMIT). */
export const RELATED_TESTS_STDOUT_LIMIT = 512_000;
/** Test runners supported by server-driven related-test discovery. */
export const RelatedTestRunnerId = z.enum(["vitest", "jest"]);
export type RelatedTestRunnerId = z.infer<typeof RelatedTestRunnerId>;

/** `FactoryTuning` fields for server-driven related tests (spread into `FactoryTuning`). */
export const FACTORY_RELATED_TESTS_TUNING_SHAPE = {
  /** Run related test files found by the project's test runner (Vitest or Jest) on the PR head. */
  relatedTests: z.boolean().default(true),
  /** Max related test files to run locally when CI exists; past this CI decides. */
  relatedTestsLimit: z.int().positive().default(RELATED_TESTS_DEFAULT_LIMIT),
};

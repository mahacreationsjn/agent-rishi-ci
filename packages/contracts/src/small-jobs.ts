import { z } from "zod";
import { Id, ProviderId, Timestamp } from "./common";

/** Small side jobs on the utility model (§7.4): what they used, for the usage ledger. */

/**
 * Who started the work a ledger row belongs to. `factory`: software- and dark-factory work.
 * `utility`: small side jobs on the utility model (§7.4), shown as "Small jobs".
 */
export const UsageSource = z.enum([
  "user",
  "orchestrator",
  "pm",
  "automation",
  "factory",
  "utility",
]);
export type UsageSource = z.infer<typeof UsageSource>;

/**
 * What one small job on the utility model used (§7.4), as its CLI reported it. A field the CLI
 * didn't report is absent, never 0; `inputTokens` is the uncached input, as in `Usage`.
 */
export const OneShotUsage = z.object({
  inputTokens: z.int().nonnegative().optional(),
  outputTokens: z.int().nonnegative().optional(),
  cachedInputTokens: z.int().nonnegative().optional(),
  cacheWriteTokens: z.int().nonnegative().optional(),
  reasoningTokens: z.int().nonnegative().optional(),
  /** USD where the CLI reports it. */
  costUsd: z.number().nonnegative().optional(),
});
export type OneShotUsage = z.infer<typeof OneShotUsage>;

/**
 * A small job's usage receipt (`usage.utility.recorded`): one ledger row with no session, source
 * `utility`, on the CLI's own sign-in, attributed to the project the job was for.
 */
export const UtilityUsageReceipt = z.strictObject({
  jobId: z.uuid(),
  /** What the job was, e.g. "session title", "factory classification". */
  job: z.string().min(1).max(100),
  provider: ProviderId,
  /** The model that answered, else the one asked for, else "default". */
  model: z.string().min(1),
  projectId: Id.nullable(),
  usage: OneShotUsage,
  /** Set when the job failed after its CLI reported what it used. */
  failed: z.boolean().optional(),
  at: Timestamp,
});
export type UtilityUsageReceipt = z.infer<typeof UtilityUsageReceipt>;

/** The runner's answer to `provider.oneShot` (§7.4). */
export const OneShotResult = z.object({
  text: z.string(),
  /** The model that answered when the CLI said, else the one asked for. */
  model: z.string(),
  /** What the job used, where the CLI reported it (absent from older runners). */
  usage: OneShotUsage.optional(),
  /** The job failed after its CLI reported `usage`: why (`text` is then empty). */
  failed: z.string().optional(),
});
export type OneShotResult = z.infer<typeof OneShotResult>;

import { z } from "zod";

/**
 * Provider-specific prompt caching support classification (M1/M2).
 * Prevents reporting unsupported or unverified providers as discounted cache hits.
 */
export const CacheSupportKind = z.enum([
  "supported_discounted",
  "implicit_zero_write",
  "harness_dependent",
  "unverified_or_unpriced",
  "unsupported",
]);
export type CacheSupportKind = z.infer<typeof CacheSupportKind>;

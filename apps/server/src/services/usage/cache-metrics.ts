import type { CacheSupportKind, ModelPrice, TokenCounts } from "@agent-rishi/contracts";
import { findPrice } from "./prices";

/**
 * Classifies prompt-caching support honestly per provider and model pricing table (M1/M2).
 */
export function classifyCacheSupport(
  provider: string,
  model: string,
  overrides: ModelPrice[] = [],
): CacheSupportKind {
  if (provider === "fake") return "unsupported";
  const price = findPrice(provider, model, overrides);
  if (!price) {
    return provider === "claude" || provider === "codex"
      ? "supported_discounted"
      : "unverified_or_unpriced";
  }
  if (price.cacheReadPerMTok >= price.inputPerMTok) return "unsupported";
  if (price.cacheWritePerMTok === 0) return "implicit_zero_write";
  return "supported_discounted";
}

/**
 * Net USD saved by prompt caching on one usage row, or null when the model is unpriced or has
 * no cache-read discount. Accounts for extra cache-write cost over standard input tokens.
 */
export function rowCacheSavingsUsd(
  row: TokenCounts & { provider: string; model: string; ts?: string },
  overrides: ModelPrice[] = [],
): number | null {
  if (row.cacheReadTokens === 0 && row.cacheWriteTokens === 0) return null;
  const price = findPrice(row.provider, row.model, overrides, row.ts);
  if (!price || price.cacheReadPerMTok >= price.inputPerMTok) return null;
  const readSavings = (row.cacheReadTokens * (price.inputPerMTok - price.cacheReadPerMTok)) / 1e6;
  const writePenalty =
    (row.cacheWriteTokens * Math.max(0, price.cacheWritePerMTok - price.inputPerMTok)) / 1e6;
  return Math.max(0, readSavings - writePenalty);
}

/**
 * Total net cache savings across rows (USD), or null when no row has verifiable cache pricing.
 */
export function totalCacheSavingsUsd(
  rows: ReadonlyArray<TokenCounts & { provider: string; model: string; ts?: string }>,
  overrides: ModelPrice[] = [],
): number | null {
  let total = 0;
  let any = false;
  for (const row of rows) {
    const saved = rowCacheSavingsUsd(row, overrides);
    if (saved === null) continue;
    any = true;
    total += saved;
  }
  return any ? Math.round(total * 1e6) / 1e6 : null;
}

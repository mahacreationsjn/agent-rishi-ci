import type { CostSource, ModelPrice, TokenCounts } from "@agent-rishi/contracts";

const ANTHROPIC = "https://platform.claude.com/docs/en/about-claude/pricing";
const OPENAI = "https://developers.openai.com/api/docs/pricing";
const GOOGLE = "https://aistudio.google.com/docs/pricing";
const AS_OF = "2026-11-10";
const CHECKED = "2026-11-30";

type Row = [
  model: string,
  label: string,
  input: number,
  output: number,
  read: number,
  write: number,
];

function table(provider: string, sourceUrl: string, rows: Row[], asOf = AS_OF): ModelPrice[] {
  return rows.map(([model, label, input, output, read, write]) => ({
    provider,
    model,
    label,
    inputPerMTok: input,
    outputPerMTok: output,
    cacheReadPerMTok: read,
    cacheWritePerMTok: write,
    asOf,
    sourceUrl,
  }));
}

/**
 * Gemini models at Google's standard rates for prompts of any length (Gemini 4 has no
 * prompt-length tiers). Context caching is implicit, so there is no cache-write charge. Gemini 4
 * Carbon and Argon are at the rates that apply from 2026-12-01; Gemini 3.8 and 3.6 Flash at the
 * rates that apply until 2026-12-31 (`LATER` has the next ones).
 */
const GEMINI: Row[] = [
  ["gemini-4-neon", "Gemini 4 Neon", 3, 15, 0.15, 0],
  ["gemini-4-carbon", "Gemini 4 Carbon", 4, 20, 0.2, 0],
  ["gemini-4-argon", "Gemini 4 Argon", 4, 20, 0.2, 0],
  ["gemini-4-hydrogen", "Gemini 4 Hydrogen", 1.5, 7.5, 0.075, 0],
  ["gemini-3.8-flash", "Gemini 3.8 Flash", 0.75, 3.75, 0.075, 0],
  ["gemini-3.6-flash", "Gemini 3.6 Flash", 0.75, 3.75, 0.075, 0],
];

/** Rupees in a dollar on 2026-12-15, for a provider that lists its prices in rupees. */
const INR_PER_USD = 92.27;
const SARVAM = "https://docs.sarvam.ai/api/getting-started/pricing";
const rupees = (inr: number) => Math.round((inr / INR_PER_USD) * 1e5) / 1e5;

/**
 * Sarvam AI's own models (introductory prices, through the end of 2026; GST is extra). The
 * open-weight models it serves (`gemma4`, `glm5.3`, …) are left out: other servers, a local one
 * included, use the same ids, and a price here can't tell them apart.
 */
const SARVAM_MODELS: Row[] = [
  ["sarvam-105b", "Sarvam 105B", rupees(10), rupees(25), rupees(0.25), 0],
  [
    "sarvam-105b-conversations",
    "Sarvam 105B Conversations",
    rupees(10),
    rupees(25),
    rupees(0.25),
    0,
  ],
];

/**
 * Bundled list prices in USD per million tokens, checked against the providers' pricing pages
 * (each row's `asOf`). Cache writes are the 5-minute rate for Claude and the 30-minute rate for
 * GPT-6.2; OpenAI charges none for the older models Codex runs. Haiku 5.5 uses its rate for
 * prompts up to 100k tokens, GPT-6.2 its rate for prompts up to 272k. Gemini CLI and Antigravity
 * CLI share Google's rates. Users can override or add models in the usage settings.
 */
export const BUNDLED_PRICES: ModelPrice[] = [
  ...table("claude", ANTHROPIC, [
    ["claude-fable-5-2", "Fable 5.2", 8, 40, 0.2, 10],
    ["claude-fable-5-1", "Fable 5.1", 10, 50, 0.25, 12.5],
    ["claude-fable-5", "Fable 5", 10, 50, 1, 12.5],
    ["claude-opus-5-6", "Opus 5.6", 4, 20, 0.2, 5],
    ["claude-opus-5-5", "Opus 5.5", 4, 20, 0.2, 5],
    ["claude-opus-5", "Opus 5", 5, 25, 0.5, 6.25],
    ["claude-opus-4-8", "Opus 4.8", 5, 25, 0.5, 6.25],
    ["claude-opus-4-7", "Opus 4.7", 5, 25, 0.5, 6.25],
    ["claude-opus-4-6", "Opus 4.6", 5, 25, 0.5, 6.25],
    ["claude-opus-4-5", "Opus 4.5", 5, 25, 0.5, 6.25],
    ["claude-opus-4-1", "Opus 4.1", 15, 75, 1.5, 18.75],
    ["claude-opus-4", "Opus 4", 15, 75, 1.5, 18.75],
    ["claude-sonnet-5-6", "Sonnet 5.6", 2, 10, 0.1, 2.5],
    ["claude-sonnet-5-5", "Sonnet 5.5", 2, 10, 0.1, 2.5],
    ["claude-sonnet-5", "Sonnet 5", 2, 10, 0.2, 2.5],
    ["claude-sonnet-4-6", "Sonnet 4.6", 3, 15, 0.3, 3.75],
    ["claude-sonnet-4-5", "Sonnet 4.5", 3, 15, 0.3, 3.75],
    ["claude-haiku-5-5", "Haiku 5.5", 0.1, 0.5, 0.01, 0.125],
    ["claude-haiku-4-5", "Haiku 4.5", 1, 5, 0.1, 1.25],
  ]),
  ...table("codex", OPENAI, [
    ["gpt-6.2-astra", "GPT-6.2 Astra", 8, 40, 0.4, 10],
    ["gpt-6.2-sol", "GPT-6.2 Sol", 2, 10, 0.1, 2.5],
    ["gpt-6.1-sol", "GPT-6.1 Sol", 2, 10, 0.1, 0],
    ["gpt-6.1-terra", "GPT-6.1 Terra", 1, 5, 0.05, 0],
    ["gpt-6-sol", "GPT-6 Sol", 2, 10, 0.2, 0],
    ["gpt-6-astra", "GPT-6 Astra", 10, 50, 1, 0],
    ["gpt-6-luna", "GPT-6 Luna", 0.1, 0.5, 0.01, 0],
    ["gpt-5.6-sol", "GPT-5.6 Sol", 4, 20, 0.4, 0],
    ["gpt-5.6-terra", "GPT-5.6 Terra", 2, 12, 0.2, 0],
    ["gpt-5.6-luna", "GPT-5.6 Luna", 0.2, 1.2, 0.02, 0],
    ["gpt-5.5", "GPT-5.5", 5, 30, 0.5, 0],
    ["gpt-5.4", "GPT-5.4", 2.5, 15, 0.25, 0],
    ["gpt-5.4-mini", "GPT-5.4 mini", 0.75, 4.5, 0.075, 0],
    ["gpt-5.3-codex", "GPT-5.3 Codex", 1.75, 14, 0.175, 0],
    ["gpt-5.2-codex", "GPT-5.2 Codex", 1.75, 14, 0.175, 0],
    ["gpt-5.2", "GPT-5.2", 1.75, 14, 0.175, 0],
    ["gpt-5.1-codex-max", "GPT-5.1 Codex Max", 1.25, 10, 0.125, 0],
    ["gpt-5.1-codex-mini", "GPT-5.1 Codex mini", 0.25, 2, 0.025, 0],
    ["gpt-5.1-codex", "GPT-5.1 Codex", 1.25, 10, 0.125, 0],
    ["gpt-5.1", "GPT-5.1", 1.25, 10, 0.125, 0],
    ["gpt-5-codex", "GPT-5 Codex", 1.25, 10, 0.125, 0],
    ["gpt-5-mini", "GPT-5 mini", 0.25, 2, 0.025, 0],
    ["gpt-5", "GPT-5", 1.25, 10, 0.125, 0],
    ["o3", "o3", 2, 8, 0.5, 0],
    ["o4-mini", "o4-mini", 1.1, 4.4, 0.275, 0],
  ]),
  ...table("gemini", GOOGLE, GEMINI, CHECKED),
  ...table(
    "gemini",
    "https://aistudio.google.com/docs/pricing#gemini-omni-1.2-flash",
    [["gemini-omni-1.2-flash", "Gemini Omni 1.2 Flash video", 1.5, 12, 0, 0]],
    "2026-12-02",
  ),
  ...table("antigravity", GOOGLE, GEMINI, CHECKED),
  ...table("opencode", SARVAM, SARVAM_MODELS, "2026-12-15"),
];

/** Rates a provider announced from a day on. A turn is priced at the rate of its own day. */
const LATER = [
  {
    from: "2027-01-01",
    models: ["gemini-3.8-flash", "gemini-3.6-flash"],
    rates: { inputPerMTok: 1.5, outputPerMTok: 7.5, cacheReadPerMTok: 0.15, cacheWritePerMTok: 0 },
  },
];

function rateOf(price: ModelPrice, at: string): ModelPrice {
  const next = LATER.findLast(({ from, models }) => at >= from && models.includes(price.model));
  return next ? { ...price, ...next.rates } : price;
}

/** The bundled prices as they are on a day (an ISO time), today's unless said. */
export const bundledPrices = (at = new Date().toISOString()): ModelPrice[] =>
  BUNDLED_PRICES.map((price) => rateOf(price, at));

/**
 * Claude Code's model aliases and the model each stands for now (the newest of its family).
 * A turn recorded under an alias is reported and priced as that model, so one model is never
 * split across two rows.
 */
const CLAUDE_ALIASES: Record<string, string> = {
  fable: "claude-fable-5-2",
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
};

/**
 * The model id reports use: a Claude Code alias becomes the model it stands for, keeping a
 * context suffix (`opus[1m]` -> `claude-opus-5-5[1m]`). Any other id is returned as it is.
 */
export function canonicalModel(provider: string, model: string): string {
  if (provider !== "claude") return model;
  const m = /^\s*([^[\s]+)\s*(\[[^\]]*\])?\s*$/.exec(model);
  const alias = m?.[1]?.toLowerCase();
  const target = alias && Object.hasOwn(CLAUDE_ALIASES, alias) ? CLAUDE_ALIASES[alias] : undefined;
  return target ? `${target}${m?.[2] ?? ""}` : model;
}

/** Model ids as providers report them can carry a context suffix, e.g. `claude-opus-5[1m]`. */
function normalizeModel(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, "");
}

/**
 * Model vendors whose `<vendor>/<model>` ids (OpenCode's form, e.g. `anthropic/claude-opus-5-5`)
 * are priced from another provider's bundled table: the same models at the same list prices.
 */
const VENDOR_TABLES: Record<string, string> = { anthropic: "claude", openai: "codex" };

/**
 * Another provider's table for a model this provider has no price for: Antigravity CLI runs
 * Claude models under their own ids (`claude-opus-4-6-thinking`), priced as Claude's.
 */
function crossTable(provider: string, model: string): { provider: string; model: string } | null {
  const slash = model.indexOf("/");
  const vendor = slash > 0 ? VENDOR_TABLES[model.slice(0, slash).toLowerCase()] : undefined;
  if (vendor && vendor !== provider) return { provider: vendor, model: model.slice(slash + 1) };
  if (provider === "antigravity" && normalizeModel(model).startsWith("claude-")) {
    return { provider: "claude", model };
  }
  return null;
}

/**
 * OpenCode's own free models (`opencode/<model>-free`) cost nothing. OpenCode reports no cost
 * for them, which would otherwise read as "not priced" and, when unpriced models are refused
 * (`failClosedUnpriced`), stop them.
 */
function freeModel(provider: string, model: string): ModelPrice | null {
  if (provider !== "opencode" || !/^opencode\/.+-free$/.test(normalizeModel(model))) return null;
  const zero = { inputPerMTok: 0, outputPerMTok: 0, cacheReadPerMTok: 0, cacheWritePerMTok: 0 };
  return { provider, model, label: "Free on OpenCode", ...zero, asOf: "2026-12-15" };
}

/**
 * The price for a model: user overrides first, then the bundled table; within each, an exact
 * id match, else the longest entry the id starts with at a `-` boundary (dated snapshots such
 * as `claude-sonnet-4-5-20250929`). A Claude Code alias is priced as the model it stands for. A
 * `<vendor>/<model>` id with no price of its own falls back to the vendor's table (`anthropic/`
 * -> Claude, `openai/` -> Codex), and an Antigravity CLI Claude model to Claude's. OpenCode's
 * free models cost nothing. Null when nothing matches. A bundled price is the one of `at`.
 */
export function findPrice(
  provider: string,
  model: string,
  overrides: ModelPrice[] = [],
  at = new Date().toISOString(),
): ModelPrice | null {
  const id = normalizeModel(canonicalModel(provider, model));
  // A price of the user's own for the alias itself, saved before aliases were resolved, still wins.
  const raw = normalizeModel(model);
  const own =
    raw !== id && overrides.find((p) => p.provider === provider && normalizeModel(p.model) === raw);
  if (own) return own;
  for (const list of [overrides, BUNDLED_PRICES]) {
    const of = (price: ModelPrice) => (list === BUNDLED_PRICES ? rateOf(price, at) : price);
    const candidates = list.filter((p) => p.provider === provider);
    const exact = candidates.find((p) => normalizeModel(p.model) === id);
    if (exact) return of(exact);
    let best: ModelPrice | null = null;
    for (const p of candidates) {
      const key = normalizeModel(p.model);
      if (id.startsWith(`${key}-`) && key.length > normalizeModel(best?.model ?? "").length) {
        best = p;
      }
    }
    if (best) return of(best);
  }
  const other = crossTable(provider, model);
  if (other) return findPrice(other.provider, other.model, overrides, at);
  return freeModel(provider, model);
}

/** USD for token counts at a price. */
export function priceTokens(tokens: TokenCounts, price: ModelPrice): number {
  const usd =
    (tokens.inputTokens * price.inputPerMTok +
      tokens.outputTokens * price.outputPerMTok +
      tokens.cacheReadTokens * price.cacheReadPerMTok +
      tokens.cacheWriteTokens * price.cacheWritePerMTok) /
    1_000_000;
  return Math.round(usd * 1e9) / 1e9;
}

/** The cost a ledger row is reported with: the provider's figure, else an estimate for its day. */
export function costOf(
  row: TokenCounts & {
    provider: string;
    model: string;
    reportedCostUsd: number | null;
    ts?: string;
  },
  overrides: ModelPrice[] = [],
): { costUsd: number; costSource: CostSource } {
  if (row.reportedCostUsd !== null) return { costUsd: row.reportedCostUsd, costSource: "reported" };
  const price = findPrice(row.provider, row.model, overrides, row.ts);
  if (!price) return { costUsd: 0, costSource: "unpriced" };
  return { costUsd: priceTokens(row, price), costSource: "estimated" };
}

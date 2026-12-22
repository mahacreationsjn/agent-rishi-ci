import { z } from "zod";
import { GitHubPrRef, Id, ProviderId, Role, Timestamp } from "./common";
import { TeamSession } from "./team-session";

/**
 * Usage and cost reports (§12.6). The server keeps a ledger with one row per turn: the
 * turn's own token counts (never a running total) plus who and what the work was for.
 * Costs are labelled honestly: `reported` when the provider returned a USD figure,
 * `estimated` when Agent Rishi priced the tokens from its price table, `unpriced` when neither.
 */

/** Where a cost figure came from. */
export const CostSource = z.enum(["reported", "estimated", "unpriced"]);
export type CostSource = z.infer<typeof CostSource>;

/**
 * How a provider is paid for. `subscription` (a claude.ai or ChatGPT login) shows costs as
 * "API-equivalent": what the same work would cost on API credits, not a bill.
 */
export const BillingMode = z.enum(["api", "subscription", "unknown"]);
export type BillingMode = z.infer<typeof BillingMode>;

/** Who started the work a ledger row belongs to. `factory`: software- and dark-factory work. */
export const UsageSource = z.enum(["user", "orchestrator", "pm", "automation", "factory"]);
export type UsageSource = z.infer<typeof UsageSource>;

/** Token counts in the four billed categories, plus reasoning (a subset of output). */
export const TokenCounts = z.object({
  /** Uncached input tokens (excludes cache reads and writes). */
  inputTokens: z.int().nonnegative(),
  outputTokens: z.int().nonnegative(),
  cacheReadTokens: z.int().nonnegative(),
  cacheWriteTokens: z.int().nonnegative(),
  /** Reasoning/thinking tokens where reported; already counted in `outputTokens`. */
  reasoningTokens: z.int().nonnegative(),
});
export type TokenCounts = z.infer<typeof TokenCounts>;

/** One turn's usage as stored in the ledger. */
export const UsageEntry = z.object({
  ...TokenCounts.shape,
  sessionId: Id,
  turnId: Id,
  projectId: Id.nullable(),
  provider: ProviderId,
  /** The connection the session ran on; null: the CLI's own sign-in; "": unknown. */
  connectionId: z.string().nullable(),
  model: z.string(),
  role: Role,
  source: UsageSource,
  automationId: Id.nullable(),
  /** USD the provider reported for this turn, when it reports one. */
  reportedCostUsd: z.number().nonnegative().nullable(),
  /** The figure used in reports (reported, else estimated from the price table). */
  costUsd: z.number().nonnegative(),
  costSource: CostSource,
  /** When the turn first reported usage. */
  ts: Timestamp,
});
export type UsageEntry = z.infer<typeof UsageEntry>;

/** Price of a model in USD per million tokens. */
export const ModelPrice = z.object({
  provider: ProviderId,
  /** Model id or alias; matched exactly, then as a prefix (`claude-sonnet-4-5` matches dated ids). */
  model: z.string().min(1),
  label: z.string().optional(),
  inputPerMTok: z.number().nonnegative(),
  outputPerMTok: z.number().nonnegative(),
  cacheReadPerMTok: z.number().nonnegative(),
  cacheWritePerMTok: z.number().nonnegative(),
  /** Date the list price was checked (YYYY-MM-DD). */
  asOf: z.iso.date(),
  /** Where the price came from. */
  sourceUrl: z.url().optional(),
});
export type ModelPrice = z.infer<typeof ModelPrice>;

/**
 * Where work ran, as a budget names it: `connection:<id>` (an API-key connection) or
 * `sign-in:<cli>` (a CLI's own sign-in), the `connection` dimension's keys.
 */
export const BudgetConnection = z.string().regex(/^(connection|sign-in):.+$/, {
  message: "A connection is connection:<id> or sign-in:<cli>",
});
export type BudgetConnection = z.infer<typeof BudgetConnection>;

/**
 * A spend budget (§8, F10): daily or monthly, over the work its scope names. Null is "any": a
 * project budget never counts projectless work, an all-projects one does. With `perRun` the
 * limit applies to each session on its own. With `stop`, reaching the limit stops new work in
 * its scope (once budgets that stop work are enforced); without it, the budget only alerts.
 */
export const UsageBudget = z.object({
  id: Id,
  projectId: Id.nullable(),
  period: z.enum(["daily", "monthly"]),
  limitUsd: z.number().positive(),
  /** Warn once spend reaches this share of the limit (and again when it is exceeded). */
  warnAtPercent: z.int().min(1).max(100).default(80),
  enabled: z.boolean().default(true),
  /** One role's work, or every role's (null). */
  role: Role.nullable().default(null),
  /** Work on one connection or sign-in, or on any (null). */
  connection: BudgetConnection.nullable().default(null),
  teamId: Id.nullable().optional(),
  teamRunId: Id.nullable().optional(),
  teamRoleId: Id.nullable().optional(),
  /** The limit applies to each session (run) on its own, per period. */
  perRun: z.boolean().default(false),
  /** Optional lower threshold (e.g. $8 below $9 local stop) that blocks `premiumModels`. */
  escalationLimitUsd: z.number().positive().nullable().optional(),
  /** Model IDs (or prefixes) blocked once spend reaches `escalationLimitUsd`. */
  premiumModels: z.array(z.string().min(1)).optional(),
  /** Display currency for this budget scope (`USD` default, or `INR` for Sarvam BYOK). */
  currency: z.enum(["USD", "INR"]).optional(),
  /**
   * Reaching the limit stops new work. A budget saved without it (before F10b) only alerts; the
   * editor and `POST /api/usage/budgets` add budgets with it on.
   */
  stop: z.boolean().default(false),
});
export type UsageBudget = z.infer<typeof UsageBudget>;
export type UsageBudgetInit = z.input<typeof UsageBudget>;

/** `POST /api/usage/budgets`: a new budget; the server gives it its id, and Stop is on unless said. */
export const BudgetCreate = UsageBudget.omit({ id: true }).extend({
  stop: z.boolean().default(true),
});
export type BudgetCreate = z.input<typeof BudgetCreate>;

/**
 * `PATCH /api/usage/budgets/:id`: the fields to change. No defaults: a field left out stays as
 * it is (a `.partial()` of `UsageBudget` would fill its defaults in and turn Stop off).
 */
export const BudgetPatch = z
  .object({
    projectId: Id.nullable(),
    period: z.enum(["daily", "monthly"]),
    limitUsd: z.number().positive(),
    warnAtPercent: z.int().min(1).max(100),
    enabled: z.boolean(),
    role: Role.nullable(),
    connection: BudgetConnection.nullable(),
    teamId: Id.nullable(),
    teamRunId: Id.nullable(),
    teamRoleId: Id.nullable(),
    perRun: z.boolean(),
    escalationLimitUsd: z.number().positive().nullable(),
    premiumModels: z.array(z.string().min(1)),
    currency: z.enum(["USD", "INR"]),
    stop: z.boolean(),
  })
  .partial();
export type BudgetPatch = z.input<typeof BudgetPatch>;

/** The settings revision a change was made on; refused (`409 settings_changed`) if it moved since. */
const AtRevision = z.object({ revision: z.int().nonnegative() });

/** `PATCH /api/usage/budgets/:id`: the fields to change, on the revision they were read at. */
export const BudgetPatchRequest = BudgetPatch.extend(AtRevision.shape);
export type BudgetPatchRequest = z.input<typeof BudgetPatchRequest>;

/** `DELETE /api/usage/budgets/:id?revision=`. */
export const BudgetRemoveQuery = z.object({
  revision: z
    .string()
    .regex(/^\d+$/, "revision must be a whole number")
    .transform(Number)
    .pipe(z.int().nonnegative()),
});
export type BudgetRemoveQuery = z.infer<typeof BudgetRemoveQuery>;

/** `POST /api/usage/budgets/:id/limit`: a new limit. */
export const BudgetLimitRequest = z.object({
  limitUsd: z.number().positive(),
  ...AtRevision.shape,
});
export type BudgetLimitRequest = z.infer<typeof BudgetLimitRequest>;

/**
 * `POST /api/usage/budgets/:id/allow`: allow the rest of the current period (a run budget: one
 * session's). Only while budgets that stop work are enforced.
 */
export const BudgetAllowRequest = z.object({
  sessionId: Id.nullable().default(null),
  ...AtRevision.shape,
});
export type BudgetAllowRequest = z.input<typeof BudgetAllowRequest>;

/** True when the runtime knows the IANA timezone. */
export function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The owner's "allow the rest of this period" for a budget that stopped work: one per budget,
 * period (its first day, in the timezone it was counted in) and, for a run budget, session.
 * Kept by the server; a settings save never sets or clears one.
 */
export const BudgetAllowance = z.object({
  budgetId: Id,
  period: z.iso.date(),
  timezone: z.string(),
  sessionId: Id.nullable(),
});
export type BudgetAllowance = z.infer<typeof BudgetAllowance>;

/** `POST /api/inbox/:id/budget`: the owner's answer to a budget that stopped work. */
export const BudgetStopAnswer = z.discriminatedUnion("decision", [
  /** Raise the limit to a figure above what is spent now. */
  z.object({ decision: z.literal("raise"), limitUsd: z.number().positive() }),
  /** Allow the rest of this period. */
  z.object({ decision: z.literal("allow") }),
  /** Keep it stopped: not asked again in this episode. */
  z.object({ decision: z.literal("keep") }),
]);
export type BudgetStopAnswer = z.infer<typeof BudgetStopAnswer>;

/**
 * One stop of a budget, from when it takes effect until it clears (§8, F10b): a budget, period
 * and (run budgets) session. The Inbox asks once per episode. `kept`: the owner chose to keep it
 * stopped, so it isn't asked again until it clears and stops again. Kept by the server.
 */
export const BudgetStopEpisode = z.object({
  id: Id,
  budgetId: Id,
  period: z.iso.date(),
  timezone: z.string(),
  sessionId: Id.nullable(),
  /** The limit it stopped at. */
  limitUsd: z.number().positive(),
  startedAt: Timestamp,
  state: z.enum(["open", "kept", "cleared"]),
  inboxItemId: Id,
  /**
   * The owner's answer that ended it (null: dismissed, or it cleared another way), written with
   * the episode's end so its Inbox item is closed with that answer even after a crash.
   */
  answer: BudgetStopAnswer.nullable().default(null),
  /** The answer was a dismissal of the item (closed as dismissed, not resolved). */
  dismissed: z.boolean().default(false),
});
export type BudgetStopEpisode = z.infer<typeof BudgetStopEpisode>;

/** User-editable usage settings (`usage-settings.json` in the data directory). */
export const UsageSettings = z.object({
  /** Price overrides and additions; they win over the bundled table for the same model. */
  prices: z.array(ModelPrice).default([]),
  budgets: z.array(UsageBudget).default([]),
  /** Raise an inbox item when a rate-limit window reaches this percentage. */
  rateLimitWarnPercent: z.int().min(1).max(100).default(85),
  /** IANA timezone that days and months are counted in; the machine's when null. */
  timezone: z.string().nullable().default(null),
  /** Counts every change to the file, so a save made on older settings is refused. */
  revision: z.int().nonnegative().default(0),
  /** Kept by the server (`BudgetAllowance`). */
  allowances: z.array(BudgetAllowance).default([]),
  /** Kept by the server (`BudgetStopEpisode`). */
  episodes: z.array(BudgetStopEpisode).default([]),
  /** When true, paid dispatch to unpriced models (no reported cost or ModelPrice) fails closed. */
  failClosedUnpriced: z.boolean().default(false),
  /** Reference INR-per-USD rate for displaying Sarvam INR alongside USD. */
  inrPerUsd: z.number().positive().default(85),
});
export type UsageSettings = z.infer<typeof UsageSettings>;
export type UsageSettingsInit = z.input<typeof UsageSettings>;

/**
 * `PUT /api/usage/settings`: the owner's settings with the revision they were read at. Refused
 * with `409 settings_changed` if the file changed since; allowances and stop episodes are the
 * server's and stay as they are.
 */
export const UsageSettingsUpdate = z.object({
  // Every field is required: a request that leaves one out is refused, never filled with defaults.
  prices: z.array(ModelPrice),
  budgets: z.array(UsageBudget),
  rateLimitWarnPercent: z.int().min(1).max(100),
  timezone: z
    .string()
    .refine(isTimeZone, { message: "Not a timezone this machine knows" })
    .nullable(),
  failClosedUnpriced: z.boolean().optional(),
  inrPerUsd: z.number().positive().optional(),
  revision: z.int().nonnegative(),
});
export type UsageSettingsUpdate = z.input<typeof UsageSettingsUpdate>;

/** `GET /api/usage/settings` and every change to it. */
export const UsageSettingsResponse = z.object({
  settings: UsageSettings,
  /** The bundled list prices (read-only; override them in `settings.prices`). */
  bundledPrices: z.array(ModelPrice),
  /**
   * Whether budgets with Stop stop work yet. Off until budgets that stop work are complete
   * (F10b4): until then a budget's Stop is saved but holds nothing.
   */
  enforced: z.boolean().default(false),
});
export type UsageSettingsResponse = z.infer<typeof UsageSettingsResponse>;

/** Range and filters for report queries. Dates are inclusive local days (YYYY-MM-DD). */
export const UsageQuery = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  projectId: Id.optional(),
  provider: ProviderId.optional(),
  /**
   * Where the work ran: `connection:<id>`, `sign-in:<cli>` or `unknown` (the `connection`
   * dimension's keys).
   */
  connection: z.string().optional(),
  model: z.string().optional(),
  role: Role.optional(),
  source: UsageSource.optional(),
  teamId: Id.optional(),
  teamRunId: Id.optional(),
  teamRoleId: Id.optional(),
});
export type UsageQuery = z.infer<typeof UsageQuery>;

/** Totals over a set of ledger rows. */
export const UsageTotals = z.object({
  ...TokenCounts.shape,
  costUsd: z.number().nonnegative(),
  /** Part of `costUsd` that is estimated rather than reported. */
  estimatedCostUsd: z.number().nonnegative(),
  /** Turns whose model has no price and no reported cost. */
  unpricedTurns: z.int().nonnegative(),
  turns: z.int().nonnegative(),
  sessions: z.int().nonnegative(),
  cacheHitRate: z.number().min(0).max(1).nullable(),
  cacheSavingsUsd: z.number().nonnegative().nullable().optional(),
});
export type UsageTotals = z.infer<typeof UsageTotals>;

/** Dimensions reports break down by. */
export const UsageDimension = z.enum([
  "provider",
  "connection",
  "model",
  "project",
  "team",
  "role",
  "source",
]);
export type UsageDimension = z.infer<typeof UsageDimension>;

/** One value of a dimension with its daily cost and tokens (aligned with `UsageReport.days`). */
export const UsageSeries = z.object({
  key: z.string(),
  label: z.string(),
  costUsd: z.number().nonnegative(),
  estimatedCostUsd: z.number().nonnegative(),
  tokens: z.int().nonnegative(),
  turns: z.int().nonnegative(),
  sessions: z.int().nonnegative(),
  dailyCostUsd: z.array(z.number().nonnegative()),
  dailyTokens: z.array(z.int().nonnegative()),
});
export type UsageSeries = z.infer<typeof UsageSeries>;

/** A session ranked by cost. */
export const UsageSessionRow = z.object({
  sessionId: Id,
  title: z.string(),
  projectId: Id.nullable(),
  projectName: z.string().nullable(),
  provider: ProviderId,
  model: z.string(),
  role: Role,
  source: UsageSource,
  costUsd: z.number().nonnegative(),
  estimated: z.boolean(),
  tokens: z.int().nonnegative(),
  turns: z.int().nonnegative(),
  lastAt: Timestamp,
  pr: GitHubPrRef.nullable(),
});
export type UsageSessionRow = z.infer<typeof UsageSessionRow>;

/** Spend of one automation. */
export const AutomationSpend = z.object({
  automationId: Id,
  name: z.string(),
  costUsd: z.number().nonnegative(),
  sessions: z.int().nonnegative(),
});
export type AutomationSpend = z.infer<typeof AutomationSpend>;

/** `GET /api/usage/report`. */
export const UsageReport = z.object({
  query: UsageQuery,
  timezone: z.string(),
  /** Local days in the range, oldest first. */
  days: z.array(z.iso.date()),
  totals: UsageTotals,
  /** The same totals for the equally long range just before (for trend arrows). */
  previousTotals: UsageTotals,
  series: z.record(UsageDimension, z.array(UsageSeries)),
  topSessions: z.array(UsageSessionRow),
  automations: z.object({
    manualCostUsd: z.number().nonnegative(),
    automationCostUsd: z.number().nonnegative(),
    factoryCostUsd: z.number().nonnegative(),
    byAutomation: z.array(AutomationSpend),
  }),
  averages: z.object({
    /** Spend divided by the days in range that had any use (null with none). */
    perActiveDayUsd: z.number().nonnegative().nullable(),
    /** Days in range with any use. */
    activeDays: z.int().nonnegative(),
    perSessionUsd: z.number().nonnegative().nullable(),
    /** Spend of sessions whose PR merged, divided by the merged PRs (null with none). */
    perMergedPrUsd: z.number().nonnegative().nullable(),
    mergedPrs: z.int().nonnegative(),
  }),
  /** How each provider in the range is billed, for the "API-equivalent" label. */
  billing: z.record(ProviderId, BillingMode),
});
export type UsageReport = z.infer<typeof UsageReport>;

/** One turn's usage for the turn footer. */
export const TurnUsage = z.object({
  ...TokenCounts.shape,
  turnId: Id,
  costUsd: z.number().nonnegative(),
  costSource: CostSource,
});
export type TurnUsage = z.infer<typeof TurnUsage>;

/** One model's share of a subagent run's cost. */
export const SubagentModelCost = z.object({
  ...TokenCounts.shape,
  /** The model the tokens were priced as (the session's model when the provider named none). */
  model: z.string(),
  /** The price table's name for the model, when it has one. */
  label: z.string().optional(),
  costUsd: z.number().nonnegative(),
  costSource: CostSource,
});
export type SubagentModelCost = z.infer<typeof SubagentModelCost>;

/**
 * What a finished subagent run cost, priced from `SubagentStats.usage` when read (§7.3). Display
 * only: the run's tokens are already in its session's turns, so this is never added to totals.
 * `reported` when every model's cost came from the provider, `unpriced` when no model could be
 * priced, else `estimated`.
 */
export const SubagentCost = z.object({
  /** The `subagent` item. */
  itemId: Id,
  costUsd: z.number().nonnegative(),
  costSource: CostSource,
  models: z.array(SubagentModelCost),
});
export type SubagentCost = z.infer<typeof SubagentCost>;

/** `GET /api/usage/sessions/:id`: totals for the session header plus per-turn rows. */
export const SessionUsage = z.object({
  sessionId: Id,
  totals: UsageTotals,
  billing: BillingMode,
  turns: z.array(TurnUsage),
  /** The cost of each finished subagent that reported tokens per model, for its card. */
  subagents: z.array(SubagentCost).default([]),
});
export type SessionUsage = z.infer<typeof SessionUsage>;

/** A provider rate-limit window as last reported. */
export const RateLimitWindow = z.object({
  provider: ProviderId,
  /** Window id from the provider: `5h`, `weekly`, `weekly-opus`, ... */
  windowId: z.string(),
  label: z.string(),
  status: z.enum(["ok", "warning", "limited"]),
  /**
   * The share used, from the latest reading that had one; null when none has been read in the
   * current window. Claude often reports only the status, so this can be older than the status.
   */
  usedPercent: z.number().min(0).max(100).nullable(),
  /** When `usedPercent` was read (null without one); can be earlier than `observedAt`. */
  usedPercentAt: Timestamp.nullable(),
  resetsAt: Timestamp.nullable(),
  /** When the latest reading (status, reset time) arrived. */
  observedAt: Timestamp,
  /** The window has reset since this reading, so the percentage is out of date. */
  stale: z.boolean(),
});
export type RateLimitWindow = z.infer<typeof RateLimitWindow>;

/** `GET /api/usage/limits`. */
export const RateLimitsResponse = z.object({
  windows: z.array(RateLimitWindow),
  warnPercent: z.int(),
  billing: z.record(ProviderId, BillingMode),
});
export type RateLimitsResponse = z.infer<typeof RateLimitsResponse>;

/** How much work a stopping budget is holding right now (§8, F10b). */
export const BudgetHeldCounts = z.object({
  starts: z.int().nonnegative(),
  messages: z.int().nonnegative(),
  compactions: z.int().nonnegative(),
  videos: z.int().nonnegative().optional(),
});
export type BudgetHeldCounts = z.infer<typeof BudgetHeldCounts>;

export const ZERO_BUDGET_HELD: BudgetHeldCounts = { starts: 0, messages: 0, compactions: 0 };

/** Total operations held (`starts + messages + compactions`). */
export function totalBudgetHeld(held: BudgetHeldCounts | undefined): number {
  return held ? held.starts + held.messages + held.compactions + (held.videos ?? 0) : 0;
}

/** Where one session stands under a run budget. */
export const BudgetRunStatus = z.object({
  sessionId: Id,
  spentUsd: z.number().nonnegative(),
  /** INR equivalent when budget currency is INR (or FX conversion is surfaced). */
  spentInr: z.number().nonnegative().optional(),
  percent: z.number().nonnegative(),
  state: z.enum(["ok", "warning", "exceeded"]),
  /** It stops this session's new work now. */
  stopping: z.boolean(),
  /** What is currently held for this session. */
  held: BudgetHeldCounts.optional(),
});
export type BudgetRunStatus = z.infer<typeof BudgetRunStatus>;

/**
 * Where a budget stands in its current period. A run budget's figures are its most-spending
 * session's; `runs` lists the sessions at or past its warning share.
 */
export const BudgetStatus = z.object({
  budget: UsageBudget,
  periodStart: z.iso.date(),
  spentUsd: z.number().nonnegative(),
  /** INR equivalent when budget currency is INR (or FX conversion is surfaced). */
  spentInr: z.number().nonnegative().optional(),
  percent: z.number().nonnegative(),
  state: z.enum(["ok", "warning", "exceeded"]),
  /** It stops new work now (only once budgets that stop work are enforced). */
  stopping: z.boolean().default(false),
  /** The owner allowed the rest of this period (all of it, for a budget that isn't per run). */
  allowed: z.boolean().default(false),
  /** Work currently held by this budget. */
  held: BudgetHeldCounts.default({ starts: 0, messages: 0, compactions: 0 }),
  runs: z.array(BudgetRunStatus).default([]),
});
export type BudgetStatus = z.infer<typeof BudgetStatus>;

/**
 * What the gate checks work against (§8, F10b): its project, role, where it runs (a
 * `BudgetConnection`), and the session it continues (none for a new start).
 */
export const BudgetTarget = z.object({
  projectId: Id.nullable(),
  role: Role,
  connection: BudgetConnection,
  sessionId: Id.nullable(),
  team: TeamSession.optional(),
  provider: ProviderId.optional(),
  model: z.string().min(1).nullable().optional(),
});
export type BudgetTarget = z.infer<typeof BudgetTarget>;

/** A budget that stops a target's work now, and what it counts. */
export const BudgetHold = z.object({
  budgetId: Id,
  periodStart: z.iso.date(),
  sessionId: Id.nullable(),
  spentUsd: z.number().nonnegative(),
  /** INR equivalent when budget currency is INR (or FX conversion is surfaced). */
  spentInr: z.number().nonnegative().optional(),
  limitUsd: z.number().nonnegative(), // 0: no budget is behind it (`failClosedUnpriced`).
  /** Why, in words: "Monthly budget for Shop: $52.10 of $50.00". */
  reason: z.string(),
});
export type BudgetHold = z.infer<typeof BudgetHold>;

/** `GET /api/usage/budgets`. */
export const BudgetsResponse = z.object({
  budgets: z.array(BudgetStatus),
  /** The settings revision these budgets were read at: what a change to one of them is made on. */
  revision: z.int().nonnegative(),
});
export type BudgetsResponse = z.infer<typeof BudgetsResponse>;

/** `GET /api/usage/projects/:id`: the project home spend card. */
export const ProjectSpend = z.object({
  projectId: Id,
  todayUsd: z.number().nonnegative(),
  last7Usd: z.number().nonnegative(),
  monthUsd: z.number().nonnegative(),
  estimated: z.boolean(),
  /** Last 14 local days, oldest first. */
  dailyUsd: z.array(z.number().nonnegative()),
  topModel: z.string().nullable(),
  budgets: z.array(BudgetStatus),
  billing: z.record(ProviderId, BillingMode),
});
export type ProjectSpend = z.infer<typeof ProjectSpend>;

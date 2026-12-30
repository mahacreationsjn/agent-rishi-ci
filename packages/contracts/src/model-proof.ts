import { z } from "zod";

/**
 * How it is known which model answered, from least to most (`docs/research-quality-design.md` §4):
 * - `asked`: only what Agent Rishi asked for;
 * - `cli`: the agent CLI says which model ran;
 * - `answer`: Agent Rishi read the name in the API's own answers.
 */
export const ModelProof = z.enum(["asked", "cli", "answer"]);
export type ModelProof = z.infer<typeof ModelProof>;

/** Whether `have` says at least as much as `need`. */
export const provesEnough = (have: ModelProof, need: ModelProof): boolean =>
  ModelProof.options.indexOf(have) >= ModelProof.options.indexOf(need);

/** The most names kept of one session, and the longest: a report isn't a log. */
export const MAX_ANSWERED_MODELS = 20;
export const MAX_MODEL_NAME = 200;
const ModelName = z.string().min(1).max(MAX_MODEL_NAME);

/** The models whose answers a session has used so far, by the names that came back. */
export const AnsweringModels = z.strictObject({
  models: z.array(ModelName).max(MAX_ANSWERED_MODELS),
  known: ModelProof,
});
export type AnsweringModels = z.infer<typeof AnsweringModels>;

/** Who a team's report is from: what was asked for, what answered, and how that is known. */
export const ReportModel = z.strictObject({
  /** The sign-in or the connection, as people name it. */
  source: z.string().min(1),
  /** Null: the source's own default. */
  asked: z.string().min(1).nullable(),
  answered: z.array(ModelName).max(MAX_ANSWERED_MODELS),
  proof: ModelProof,
});
export type ReportModel = z.infer<typeof ReportModel>;

/** One model's full name: a pattern would name several. */
const OneModel = ModelName.regex(/^[^\s,*?]+$/, "Name one model, without spaces or wildcards");

/**
 * The one source and model a role runs on, or not at all: no fallback. A connection goes by its
 * unique name, since its ID is another one on every computer.
 */
export const ExactModel = z.strictObject({
  source: z
    .string()
    .regex(
      /^(?:sign-in:[a-z][a-z0-9-]{0,63}|connection:\S(?:.{0,98}\S)?)$/,
      'Use "sign-in:<cli>" or "connection:<name>"',
    ),
  model: OneModel,
  /** The least that will do; absent: whatever the source can give, shown with the report. */
  proof: ModelProof.optional(),
  /** How many tokens it takes, where nothing else says so. */
  context: z.int().min(1_000).max(10_000_000).optional(),
  /** Other names this model answers under, such as a dated one. */
  answersAs: z.array(OneModel).min(1).max(20).optional(),
});
export type ExactModel = z.infer<typeof ExactModel>;

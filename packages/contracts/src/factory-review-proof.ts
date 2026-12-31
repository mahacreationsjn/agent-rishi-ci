import { z } from "zod";

/**
 * What a reviewer's approval has to show (§10.1): how each acceptance criterion and each rule of
 * the approved spec was checked, which comments of trusted people it answered, and how risky the
 * change was judged to be. `ReviewVerdict` (`factory-api.ts`) carries them; the server refuses an
 * approval that leaves one out (`review-proof.ts`).
 */

/** Most entries of `rules` and `comments` a stored verdict keeps, and the longest text of each. */
const PROOF_ENTRIES = 60;
const PROOF_TEXT_MAX = 2_000;

/** How a rule was checked. */
export const RuleProofHow = z.enum(["test", "command", "read_only"]);
export type RuleProofHow = z.infer<typeof RuleProofHow>;

/** One acceptance criterion or spec rule, with how the reviewer checked it. */
export const RuleProof = z.object({
  rule: z.string().min(1).describe("The criterion or spec rule, as the brief words it."),
  criterion: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("When it is one of the acceptance criteria: its number in the brief (1-based)."),
  how: RuleProofHow.describe(
    "`test`: a test that covers it, named in `evidence`. `command`: a command you ran, with its result in `evidence`. `read_only`: you only read the code, and `evidence` says why running it wasn't possible. Not enough for a risky change.",
  ),
  evidence: z
    .string()
    .min(1)
    .describe("The test, or the command and its result, or the reason it was only read."),
  tried: z
    .string()
    .optional()
    .describe("Risky changes: how you tried to break the rule by running the changed code."),
});
export type RuleProof = z.infer<typeof RuleProof>;

/** How a reviewer answered one comment of a trusted person on the pull request. */
export const CommentAnswer = z.object({
  id: z.string().min(1).describe("The comment's id from your brief, such as `c123`."),
  answer: z
    .enum(["fixed", "wrong", "follow_up"])
    .describe("`fixed` in this change, `wrong` (say why), or a `follow_up` listed in `followUps`."),
  note: z.string().optional().describe("What fixed it, or why it is wrong."),
});
export type CommentAnswer = z.infer<typeof CommentAnswer>;

/** The kinds of change that are risky: a second look at their rules, and no approval on reading alone. */
export const REVIEW_RISK_AREAS = [
  "money",
  "permissions",
  "secrets",
  "data",
  "programs",
  "machines",
  "time",
] as const;
export const ReviewRiskArea = z.enum(REVIEW_RISK_AREAS);
export type ReviewRiskArea = z.infer<typeof ReviewRiskArea>;

/**
 * How much review the change gets, decided by the server from the changed files and the spec:
 * `light` for documentation, tests and notes alone, `risky` when it touches one of the areas.
 */
export const ReviewRisk = z.object({
  tier: z.enum(["light", "standard", "risky"]),
  areas: z.array(ReviewRiskArea).default([]),
});
export type ReviewRisk = z.infer<typeof ReviewRisk>;

/** The fields `ReviewVerdict` takes: all optional, so verdicts stored before them still parse. */
export const ReviewProofFields = {
  /** Every acceptance criterion and every rule of the spec, each with how it was checked. */
  rules: z
    .array(RuleProof)
    .optional()
    .describe(
      "With `approve`: every acceptance criterion and every rule of the spec, each with how you checked it. An approval without one is refused.",
    ),
  /** Answers to the comments of trusted people on the pull request. */
  comments: z
    .array(CommentAnswer)
    .optional()
    .describe(
      "Your answer to each comment of a trusted person in your brief (`<pr_comments>`). An `approve` leaving one unanswered is refused.",
    ),
  /** Set by the server when the verdict is recorded. */
  risk: ReviewRisk.optional().describe(
    "Leave it out: Agent Rishi decides it from the changed files and the spec.",
  ),
};

/** A verdict's proof lists cut to what is stored (see `boundVerdict`). */
export function boundProof<T extends { rules?: RuleProof[]; comments?: CommentAnswer[] }>(
  verdict: T,
): Pick<T, "rules" | "comments"> {
  const cut = (text: string) =>
    text.length > PROOF_TEXT_MAX ? `${text.slice(0, PROOF_TEXT_MAX - 1)}…` : text;
  return {
    ...(verdict.rules && {
      rules: verdict.rules.slice(0, PROOF_ENTRIES).map((r) => ({
        ...r,
        rule: cut(r.rule),
        evidence: cut(r.evidence),
        ...(r.tried !== undefined && { tried: cut(r.tried) }),
      })),
    }),
    ...(verdict.comments && {
      comments: verdict.comments
        .slice(0, PROOF_ENTRIES)
        .map((c) => (c.note === undefined ? c : { ...c, note: cut(c.note) })),
    }),
  } as Pick<T, "rules" | "comments">;
}

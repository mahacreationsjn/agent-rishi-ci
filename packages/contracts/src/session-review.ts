import { z } from "zod";
import { Id, Timestamp } from "./common";
import { BudgetHold } from "./usage";

/** Most findings a review records, and the longest text of one. */
export const REVIEW_FINDINGS_MAX = 50;
export const REVIEW_PROBLEM_MAX = 4_000;

/** A review's verdict on the changes it read (§9 Reviewing a session). */
export const SessionReviewVerdict = z.enum(["approve", "request_changes"]);
export type SessionReviewVerdict = z.infer<typeof SessionReviewVerdict>;

/** One problem a reviewer found. */
export const ReviewFinding = z.object({
  /** The file, relative to the worktree; absent when it isn't about one file. */
  path: z.string().trim().min(1).max(500).optional(),
  line: z.int().positive().optional(),
  /** What is wrong, and a concrete case where it fails. */
  problem: z.string().trim().min(1).max(REVIEW_PROBLEM_MAX),
  /** Must be fixed before merging; false: can wait. */
  blocking: z.boolean(),
});
export type ReviewFinding = z.infer<typeof ReviewFinding>;

/**
 * The structured verdict of a review session (`forkedFrom.kind: "review"`), recorded with its
 * result by `finish`: what the verdict card shows and "Send findings" sends to the source.
 */
export const SessionReview = z.object({
  verdict: SessionReviewVerdict,
  /** Most severe first. */
  findings: z.array(ReviewFinding).max(REVIEW_FINDINGS_MAX),
  /** When its findings were sent to the source session; a new verdict starts unsent. */
  sentAt: Timestamp.nullable().optional(),
});
export type SessionReview = z.infer<typeof SessionReview>;

/**
 * `POST /api/sessions/:id/review/send` response: the reviewed session got the findings as a
 * message (`sourceId`), now (`sent`) or after its turn (`queued`, perhaps held by a budget).
 * Answers 400 `not_a_review`, and 409 `no_findings`, `already_sent` or `source_gone`.
 */
export const SendReviewResponse = z.object({
  sourceId: Id,
  status: z.enum(["sent", "queued"]),
  heldBy: z.array(BudgetHold).optional(),
});
export type SendReviewResponse = z.infer<typeof SendReviewResponse>;

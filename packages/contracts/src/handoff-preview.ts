import { z } from "zod";
import { Id } from "./common";

/** Longest note a handoff passes on ("What should it do next?"). */
export const HANDOFF_NOTE_MAX = 4_000;
/** Longest brief a handoff accepts once the user edited it. */
export const HANDOFF_BRIEF_MAX = 32_000;

/** What a handoff starts from, besides its provider (`HandoffSessionRequest`). */
export const HandoffFrom = z.object({
  /** What the new session should do next, added to the brief; "continue" when omitted. */
  note: z.string().trim().min(1).max(HANDOFF_NOTE_MAX).optional(),
  /**
   * Hand off from the end of this finished turn of the source's root thread: the brief covers
   * the work up to it and the code is its checkpoint. Omitted: the latest moment.
   */
  turnId: Id.optional(),
  /** The brief as the user edited it, sent instead of a newly written one (`note` is in it). */
  brief: z.string().trim().min(1).max(HANDOFF_BRIEF_MAX).optional(),
  /** `HandoffPreviewResponse.turns` of the preview `brief` was made from. */
  briefTurns: z.int().nonnegative().optional(),
});

/**
 * `POST /api/sessions/:id/handoff/preview`: the brief a handoff would send, to read and edit
 * before it is sent as `HandoffSessionRequest.brief`. Creates nothing.
 */
export const HandoffPreviewRequest = HandoffFrom.pick({ turnId: true, note: true });
export type HandoffPreviewRequest = z.infer<typeof HandoffPreviewRequest>;

export const HandoffPreviewResponse = z.object({
  brief: z.string(),
  /**
   * How far the session had got when the brief was written (its turns and rollbacks, counted),
   * passed back as `briefTurns`: a handoff of the latest moment is refused (409
   * `source_changed`) once it ran a turn or was rolled back since.
   */
  turns: z.int().nonnegative(),
});
export type HandoffPreviewResponse = z.infer<typeof HandoffPreviewResponse>;

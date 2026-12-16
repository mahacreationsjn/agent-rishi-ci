import {
  type HandoffPreviewRequest,
  HandoffPreviewResponse,
  RollbackSessionResponse,
  SendReviewResponse,
} from "@agent-rishi/contracts";
import type { Fetcher } from "./http";

/** What follows a session's finished work (§9), besides forking, handing off and reviewing it. */
export interface SessionFollowupsApi {
  /** The brief a handoff would send, to edit before it is sent; creates nothing. */
  previewHandoff(sessionId: string, req: HandoffPreviewRequest): Promise<HandoffPreviewResponse>;
  /** Send a review's findings to the session it reviewed, as a message; once per verdict. */
  sendReview(reviewId: string): Promise<SendReviewResponse>;
  /** Take the conversation and the files back to the end of an earlier turn. */
  rollbackSession(sessionId: string, turnId: string): Promise<RollbackSessionResponse>;
}

export function httpFollowups({ post }: Pick<Fetcher, "post">): SessionFollowupsApi {
  const path = (id: string, rest: string) => `/sessions/${encodeURIComponent(id)}/${rest}`;
  return {
    previewHandoff: (id, req) =>
      post(path(id, "handoff/preview"), req, (v) => HandoffPreviewResponse.parse(v)),
    sendReview: (id) => post(path(id, "review/send"), {}, (v) => SendReviewResponse.parse(v)),
    rollbackSession: (id, turnId) =>
      post(path(id, "rollback"), { turnId }, (v) => RollbackSessionResponse.parse(v)),
  };
}

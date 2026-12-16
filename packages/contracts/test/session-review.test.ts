import { describe, expect, it } from "vitest";
import { SendReviewResponse, SessionResult, SessionReview } from "../src/index";

const AT = "2026-12-16T10:00:00.000Z";

describe("a review session's verdict", () => {
  it("round-trips with the session's result", () => {
    const result = {
      outcome: "success",
      summary: "Two problems",
      review: {
        verdict: "request_changes",
        findings: [
          { path: "src/a.ts", line: 12, problem: "Fails on an empty list", blocking: true },
          { problem: "No test for the retry", blocking: false },
        ],
        sentAt: AT,
      },
      at: AT,
    };
    expect(SessionResult.parse(JSON.parse(JSON.stringify(result)))).toEqual(result);
    // Results from before reviews had a verdict still parse.
    expect(SessionResult.parse({ outcome: "success", summary: "ok", at: AT }).review).toBe(
      undefined,
    );
  });

  it("refuses an unknown verdict, an empty finding and a line that isn't one", () => {
    const review = (patch: object) =>
      SessionReview.safeParse({ verdict: "approve", findings: [], ...patch }).success;
    expect(review({})).toBe(true);
    expect(review({ verdict: "maybe" })).toBe(false);
    expect(review({ findings: [{ problem: " ", blocking: true }] })).toBe(false);
    expect(review({ findings: [{ problem: "x", line: 0, blocking: true }] })).toBe(false);
  });

  it("answers where the findings went", () => {
    expect(SendReviewResponse.parse({ sourceId: "s1", status: "sent" }).status).toBe("sent");
    expect(SendReviewResponse.safeParse({ sourceId: "s1", status: "steered" }).success).toBe(false);
  });
});

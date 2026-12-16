import type { Session, SessionReview } from "@agent-rishi/contracts";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ReviewVerdict } from "@/components/thread/review-verdict";
import { createMockClient } from "@/lib/api/mock";
import { useSession } from "@/lib/queries";
import { renderWithClient } from "./utils";

const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const changes: SessionReview = {
  verdict: "request_changes",
  findings: [
    { path: "src/login.ts", line: 12, problem: "Open redirect", blocking: true },
    { problem: "No test for sign-out", blocking: false },
  ],
};

function Verdict({ review, forkedFrom }: { review: SessionReview; forkedFrom: string }) {
  const session = useSession("s-search");
  if (!session) return null;
  const reviewer: Session = {
    ...session,
    forkedFrom: { sessionId: forkedFrom, checkpoint: 1, kind: "review" },
    result: {
      outcome: "success",
      summary: "The redirect is open",
      at: "2026-12-16T10:00:00.000Z",
      review,
    },
  };
  return <ReviewVerdict session={reviewer} />;
}

describe("a review's verdict card", () => {
  it("shows the findings and sends them to the author", async () => {
    const user = userEvent.setup();
    const sendReview = vi.fn(async () => ({ sourceId: "s-search", status: "sent" as const }));
    renderWithClient(
      <Verdict review={changes} forkedFrom="s-search" />,
      { ...createMockClient(), sendReview },
      { withRouter: true },
    );
    expect(await screen.findByText("Changes requested")).toBeTruthy();
    expect(screen.getByText("src/login.ts:12")).toBeTruthy();
    expect(screen.getByText("Blocking")).toBeTruthy();
    expect(screen.getByText("Can wait")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Send findings to the author" }));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Findings sent", expect.anything()),
    );
    expect(sendReview).toHaveBeenCalledWith("s-search");
  });

  it("sends once, and not to a session that is gone", async () => {
    const view = renderWithClient(
      <Verdict review={{ ...changes, sentAt: "2026-12-16T10:05:00.000Z" }} forkedFrom="s-search" />,
      createMockClient(),
      { withRouter: true },
    );
    const sent = await screen.findByRole<HTMLButtonElement>("button", { name: "Findings sent" });
    expect(sent.disabled).toBe(true);
    view.unmount();

    renderWithClient(<Verdict review={changes} forkedFrom="nope" />, createMockClient(), {
      withRouter: true,
    });
    expect(await screen.findByText("The reviewed session is archived.")).toBeTruthy();
  });

  it("has nothing to send when the reviewer approves without notes", async () => {
    renderWithClient(
      <Verdict review={{ verdict: "approve", findings: [] }} forkedFrom="s-search" />,
      createMockClient(),
      { withRouter: true },
    );
    expect(await screen.findByText("Approved")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });
});

import { type ItemOf, NO_PLAN_REASON } from "@agent-rishi/contracts";
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PlanApprovalCard } from "@/components/thread/cards/plan-approval-card";
import { FilesPanel } from "@/components/workbench/files-panel";
import { createMockClient } from "@/lib/api/mock";
import { renderWithClient } from "./utils";

vi.mock("@pierre/diffs/react", () => ({ File: () => <pre>content</pre> }));

describe("the files panel", () => {
  it("says when a list or a file is not all of it", async () => {
    const client = createMockClient();
    const { listFiles, readFile } = client;
    client.listFiles = async (id) => ({ ...(await listFiles(id)), truncated: true });
    client.readFile = async (id, path) => ({
      ...(await readFile(id, path)),
      sizeBytes: 3 * 1024 * 1024,
      truncated: true,
    });
    renderWithClient(<FilesPanel sessionId="s-checkout" />, client);
    expect(await screen.findByTestId("files-cut")).toBeTruthy();
    expect(screen.queryByTestId("file-cut")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: /package\.json/ }));
    expect((await screen.findByTestId("file-cut")).textContent).toContain("3");
  });
});

describe("a plan's approval", () => {
  const item = (reason: string) =>
    ({
      id: "a1",
      kind: "approval_request",
      status: "in_progress",
      requestId: "r1",
      action: "plan",
      title: "Implement the plan",
      reason,
      options: ["allow_once", "deny"],
    }) as ItemOf<"approval_request">;

  it("says when there is no plan, and shows no earlier one in its place", () => {
    const { container, unmount } = renderWithClient(
      <PlanApprovalCard item={item(NO_PLAN_REASON)} sessionId="s1" compact plan="The old plan" />,
    );
    expect(screen.getByTestId("no-plan")).toBeTruthy();
    expect(container.textContent).not.toContain("The old plan");
    unmount();
    const ready = renderWithClient(
      <PlanApprovalCard item={item("Done")} sessionId="s1" compact plan="The plan" />,
    );
    expect(screen.queryByTestId("no-plan")).toBeNull();
    expect(ready.container.textContent).toContain("The plan");
  });
});

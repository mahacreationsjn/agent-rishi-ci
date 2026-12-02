import { InboxItem } from "@agent-rishi/contracts";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { InboxEntry } from "@/components/inbox/inbox-entry";
import { createMockClient } from "@/lib/api/mock";
import { groupInbox } from "@/lib/inbox";
import { renderWithClient } from "./utils";

const at = "2026-12-02T01:02:03.000Z";
const body = "First line.\n\nSecond line is visible.";
const item = InboxItem.parse({
  id: "integration-comment:approved-draft",
  kind: "integration_approval",
  status: "open",
  title: "Approve GitHub comment on fixture/example #17",
  body,
  projectId: null,
  sessionId: null,
  threadId: null,
  itemId: null,
  requestId: "approval-request-42",
  issue: { number: 17, url: "https://github.com/fixture/example/issues/17" },
  pr: null,
  automationRunId: null,
  integration: {
    actionKind: "outbound-message",
    destination: "mcp:github-issue-comments:fixture/example",
    grantId: "grant",
    credentialRevision: at,
    expiresAt: "2026-12-02T01:17:03.000Z",
    outcome: "pending",
  },
  createdAt: at,
  updatedAt: at,
  resolvedAt: null,
  resolution: null,
});

describe("integration approval Inbox", () => {
  it("shows the literal approval preview and sends the one-time answer for that request", async () => {
    const client = createMockClient();
    const resolve = vi.spyOn(client, "resolveInbox").mockResolvedValue(item);
    expect(groupInbox([item], "asks")).toMatchObject([
      {
        id: "integration_approval",
        items: [{ id: item.id }],
      },
    ]);
    renderWithClient(<InboxEntry item={item} />, client, { withRouter: true });
    expect(await screen.findByRole("heading", { name: item.title })).toBeTruthy();
    expect(screen.getByText(/First line/).textContent).toBe(body);
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    await waitFor(() =>
      expect(resolve).toHaveBeenCalledWith(item.id, {
        status: "resolved",
        integrationApproval: { requestId: item.requestId, decision: "allow_once" },
      }),
    );
  });
});

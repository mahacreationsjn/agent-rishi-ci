import type { ItemOf, ToolKindRule } from "@agent-rishi/contracts";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ruleProblem, ToolKindSettings, toolLabel } from "@/components/settings/tool-kind-settings";
import { ApprovalCard } from "@/components/thread/cards/approval-card";
import { createMockClient } from "@/lib/api/mock";
import { renderWithClient } from "./utils";

/** Settings › Autonomy › Actions only you approve, and the kind on approval cards (F9e). */

const MAIL: ToolKindRule = { server: "mail", tool: "send_email", kind: "outbound-message" };
const SLOW = { timeout: 5_000 };

describe("a new declaration", () => {
  it("names a server and a tool, once, never Agent Rishi's own", () => {
    expect(ruleProblem([], { server: "", tool: "x" })).toMatch(/Name the MCP server/);
    expect(ruleProblem([], { server: "agent-rishi", tool: "*" })).toMatch(/Agent Rishi's own/);
    expect(ruleProblem([MAIL], { server: " mail ", tool: "send_email" })).toMatch(/already/);
    expect(ruleProblem([MAIL], { server: "mail", tool: "*" })).toBeNull();
    expect(ruleProblem([], { server: "m".repeat(201), tool: "x" })).toMatch(/200 characters/);
    expect(toolLabel("*")).toBe("every tool");
  });
});

describe("Actions only you approve", () => {
  it("declares a tool, shows its kind, and removes it", async () => {
    const user = userEvent.setup();
    const client = createMockClient();
    renderWithClient(<ToolKindSettings />, client, { withRouter: true });
    const list = await screen.findByTestId("tool-kinds");
    await user.type(within(list).getByLabelText("MCP server"), "mail");
    await user.type(within(list).getByLabelText("Tool"), "send_email");
    await user.selectOptions(within(list).getByLabelText("What it does"), "outbound-message");
    const declare = within(list).getByRole("button", { name: "Declare" });
    await waitFor(() => expect((declare as HTMLButtonElement).disabled).toBe(false), SLOW);
    await user.click(declare);
    await waitFor(
      async () => expect((await client.getSnapshot()).settings.policy.toolKinds).toEqual([MAIL]),
      SLOW,
    );
    const row = await within(list).findByTestId("tool-kind");
    expect(row.textContent).toContain("mail: send_email");
    expect(within(row).getByText("outbound message")).toBeTruthy();
    await user.click(within(list).getByRole("button", { name: "Remove mail: send_email" }));
    await waitFor(
      async () => expect((await client.getSnapshot()).settings.policy.toolKinds).toEqual([]),
      SLOW,
    );
  });

  it("shows the saved list again after a refused change, and keeps the draft", async () => {
    const user = userEvent.setup();
    const client = createMockClient();
    await client.changeToolKinds({ add: MAIL });
    Object.assign(client, {
      changeToolKinds: async () => {
        throw new Error("mail: * isn't valid");
      },
    });
    renderWithClient(<ToolKindSettings />, client, { withRouter: true });
    const list = await screen.findByTestId("tool-kinds");
    await within(list).findByTestId("tool-kind", undefined, SLOW);
    await user.type(within(list).getByLabelText("MCP server"), "mail");
    await user.type(within(list).getByLabelText("Tool"), "*");
    const declare = within(list).getByRole("button", { name: "Declare" });
    await waitFor(() => expect((declare as HTMLButtonElement).disabled).toBe(false), SLOW);
    await user.click(declare);
    await waitFor(() => expect(within(list).queryAllByTestId("tool-kind")).toHaveLength(1), SLOW);
    expect(within(list).getByTestId("tool-kind").textContent).toContain("mail: send_email");
    expect((within(list).getByLabelText("Tool") as HTMLInputElement).value).toBe("*");
  });

  it("can't be edited before the saved declarations have loaded", async () => {
    const client = createMockClient();
    await client.changeToolKinds({ add: MAIL });
    const load = client.getSnapshot.bind(client);
    let arrive = () => {};
    const arrived = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    Object.assign(client, {
      getSnapshot: async () => {
        await arrived;
        return load();
      },
    });
    renderWithClient(<ToolKindSettings />, client, { withRouter: true });
    const list = await screen.findByTestId("tool-kinds");
    expect(within(list).getByText(/Loading the declared tools/)).toBeTruthy();
    expect(within(list).queryByText(/None declared/)).toBeNull();
    expect(
      (within(list).getByRole("button", { name: "Declare" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    arrive();
    await within(list).findByTestId("tool-kind", undefined, SLOW);
  });
});

describe("an approval of a declared tool", () => {
  const item = {
    id: "a1",
    kind: "approval_request",
    status: "in_progress",
    requestId: "r1",
    action: "tool",
    title: "Use stripe: refund",
    reason: "stripe: refund is a money action. Only you can approve it, one call at a time.",
    options: ["allow_once", "deny"],
    actionKind: "money",
  } as ItemOf<"approval_request">;

  it("shows its kind and offers only Approve and Deny", () => {
    renderWithClient(<ApprovalCard item={item} sessionId="s1" compact />, createMockClient());
    expect(screen.getByTestId("action-kind").textContent).toBe("money");
    expect(screen.getByText("Only you can approve this, one call at a time.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Approve/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Always allow/ })).toBeNull();
  });

  it("says why in full outside the Inbox", () => {
    renderWithClient(<ApprovalCard item={item} sessionId="s1" />, createMockClient());
    expect(screen.getByText(/is a money action/)).toBeTruthy();
    expect(screen.queryByText("Only you can approve this, one call at a time.")).toBeNull();
  });
});

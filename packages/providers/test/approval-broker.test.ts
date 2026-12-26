import type { AgentEvent } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { ApprovalBroker } from "../src/approvals";

describe("ApprovalBroker", () => {
  it("keeps two open requests apart that came with one id", async () => {
    const events: AgentEvent[] = [];
    const broker = new ApprovalBroker((e) => events.push(e));
    const ctx = { threadId: "t1", turnId: "u1" };
    const item = (title: string) => ({
      id: "approval-r1",
      kind: "approval_request" as const,
      status: "in_progress" as const,
      requestId: "r1",
      action: "command" as const,
      title,
      options: ["allow_once" as const, "deny" as const],
    });
    const first = broker.request(ctx, item("ls"));
    const second = broker.request(ctx, item("rm -rf ~"));
    const shown = events.flatMap((e) =>
      e.type === "item.started" && e.item.kind === "approval_request" ? [e.item] : [],
    );
    expect(new Set(shown.map((i) => i.requestId)).size).toBe(2);
    expect(new Set(shown.map((i) => i.id)).size).toBe(2);
    broker.respond("r1", { kind: "approval", decision: "allow_once" });
    await expect(first).resolves.toMatchObject({ decision: "allow_once" });
    expect(broker.size).toBe(1);
    broker.cancelAll();
    await expect(second).resolves.toEqual({ kind: "cancel" });
  });

  it("records who decided: the user by default, or Agent Rishi's policy", async () => {
    const events: AgentEvent[] = [];
    const broker = new ApprovalBroker((e) => events.push(e));
    const ctx = { threadId: "t1", turnId: "u1" };
    const item = (requestId: string) => ({
      id: `approval-${requestId}`,
      kind: "approval_request" as const,
      status: "in_progress" as const,
      requestId,
      action: "git_destructive" as const,
      title: "Run `git push --force`",
      options: ["allow_once" as const, "allow_session" as const, "deny" as const],
    });
    const byUser = broker.request(ctx, item("r1"));
    broker.respond("r1", { kind: "approval", decision: "allow_once" });
    await byUser;
    const byPolicy = broker.request(ctx, item("r2"));
    broker.respond("r2", {
      kind: "approval",
      decision: "deny",
      message: "Nobody is watching",
      decidedBy: "policy",
    });
    await byPolicy;
    const done = events.filter((e) => e.type === "item.completed");
    expect(done.map((e) => (e as { item: { decidedBy?: string } }).item.decidedBy)).toEqual([
      "user",
      "policy",
    ]);
  });
});

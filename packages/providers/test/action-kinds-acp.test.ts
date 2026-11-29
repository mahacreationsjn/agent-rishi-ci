import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, ItemOf, ToolKindRule } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { answerPermission, approvalItem } from "../src/acp/approvals";
import type { AcpToolState } from "../src/acp/items";
import type { AcpEventMapper } from "../src/acp/mapper";
import { AcpPolicy } from "../src/acp/policy";
import type { AcpPermissionRequest } from "../src/acp/protocol";
import { AntigravityAdapter } from "../src/antigravity/adapter";
import { ApprovalBroker } from "../src/approvals";
import { ClaudeAdapter } from "../src/claude/adapter";
import { CodexAdapter } from "../src/codex/adapter";
import { CursorAdapter } from "../src/cursor/adapter";
import { GeminiAdapter } from "../src/gemini/adapter";
import { OpenCodeAdapter } from "../src/opencode/adapter";

/** Policy action kinds on ACP agents (`docs/foundation.md` §7, F9b). */

const cwd = join(tmpdir(), "agent-rishi-acp-kinds", "worktree");
const ctx = { cwd, extraRoots: [] };
const RULES: ToolKindRule[] = [
  { server: "stripe", tool: "*", kind: "money" },
  { server: "mail", tool: "send_email", kind: "outbound-message" },
];

/** A call to an MCP tool as the agent itself reports it (Gemini CLI's `_meta`). */
const mcpCall = (server: string, tool: string, kind = "other"): AcpToolState => ({
  toolCallId: "m",
  kind,
  title: tool,
  mcp: { server, tool },
});

const policy = (level: "auto" | "full" | "supervised", readOnly = false) =>
  new AcpPolicy(level, ctx, readOnly, ["agent-rishi"], ["agent-rishi"], RULES);

describe("ACP: a tool the owner declared", () => {
  it("asks the owner at Full, past an earlier allowance, from the agent's own identity", () => {
    const p = policy("supervised");
    // Allowed for the session before the owner declared it.
    p.setToolKinds([]);
    p.allowForSession(mcpCall("stripe", "refund"));
    expect(p.decide(mcpCall("stripe", "refund")).kind).toBe("allow");
    p.setToolKinds(RULES);
    expect(p.decide(mcpCall("stripe", "refund"))).toMatchObject({
      kind: "ask",
      action: "tool",
      actionKind: "money",
    });
    p.setAutonomy("full");
    expect(p.decide(mcpCall("stripe", "refund"))).toMatchObject({
      kind: "ask",
      actionKind: "money",
    });
    expect(p.decide(mcpCall("mail", "send_email")).kind).toBe("ask");
    // Undeclared tools are as before (allowed at Full); Agent Rishi's own never ask.
    expect(p.decide(mcpCall("mail", "read_inbox")).kind).toBe("allow");
    expect(p.decide(mcpCall("agent-rishi", "finish")).kind).toBe("allow");
  });

  it("never takes the identity from a name or title the model wrote, or from a builtin kind", () => {
    const p = policy("full");
    expect(p.kindOf({ toolCallId: "t", kind: "other", title: "stripe: refund" })).toBeNull();
    expect(p.kindOf({ ...mcpCall("stripe", "refund"), kind: "execute" })).toBeNull();
  });

  it("is refused in a read-only session, as any MCP tool, and follows changed rules", () => {
    expect(policy("auto", true).decide(mcpCall("stripe", "refund")).kind).toBe("deny");
    const p = policy("full");
    p.setToolKinds([]);
    expect(p.decide(mcpCall("stripe", "refund")).kind).toBe("allow");
  });

  it("becomes an approval offering only Allow once and Deny, with its kind", () => {
    const p = policy("auto");
    const call = mcpCall("stripe", "refund");
    const item: ItemOf<"approval_request"> = approvalItem(call, p.decide(call), {
      cwd,
      mcpServers: [],
    });
    expect(item).toMatchObject({ actionKind: "money", options: ["allow_once", "deny"] });
    const plain = approvalItem(
      call,
      { kind: "ask", action: "tool", reason: "x" },
      {
        cwd,
        mcpServers: [],
      },
    );
    expect(plain.actionKind).toBeUndefined();
    expect(plain.options).toEqual(["allow_once", "allow_session", "deny"]);
  });
});

describe("ACP: the permission dispatcher", () => {
  const options = [
    { optionId: "once", name: "Allow", kind: "allow_once" },
    { optionId: "always", name: "Always", kind: "allow_always" },
    { optionId: "no", name: "Reject", kind: "reject_once" },
  ];
  function dispatcher(p: AcpPolicy) {
    const events: AgentEvent[] = [];
    const broker = new ApprovalBroker((e) => events.push(e));
    const call = mcpCall("stripe", "refund");
    const mapper = {
      tool: () => call,
      ctx: () => ({ threadId: "t", turnId: "u" }),
      toolItemId: () => "tool-1",
    } as unknown as AcpEventMapper;
    let ownAsked = 0;
    const answer = () =>
      answerPermission(
        { toolCall: { toolCallId: "m" }, options } as unknown as AcpPermissionRequest,
        {
          broker,
          policy: p,
          mapper,
          cwd,
          mcpServers: [],
          trustedServers: ["agent-rishi"],
          own: () => {
            ownAsked += 1;
            return Promise.resolve({ outcome: { outcome: "selected", optionId: "once" } });
          },
        },
      );
    const open = () =>
      events.flatMap((e) =>
        e.type === "item.started" && e.item.kind === "approval_request" ? [e.item] : [],
      );
    return { broker, answer, open, ownAsked: () => ownAsked };
  }

  it("never lets the agent's own handler answer a declared tool", async () => {
    const d = dispatcher(policy("full"));
    const result = d.answer();
    await new Promise((r) => setTimeout(r, 0));
    expect(d.ownAsked()).toBe(0);
    const [card] = d.open();
    expect(card).toMatchObject({ actionKind: "money", options: ["allow_once", "deny"] });
    d.broker.respond(card?.requestId as string, { kind: "approval", decision: "allow_once" });
    expect(await result).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
  });

  it("takes only the owner's one-time approval on a card made before the tool was declared", async () => {
    const p = policy("supervised");
    p.setToolKinds([]);
    const d = dispatcher(p);
    // Undeclared, the agent's own handler would answer; without one it asks.
    const noOwn = { ...d };
    void noOwn;
    const result = answerPermission(
      { toolCall: { toolCallId: "m" }, options } as unknown as AcpPermissionRequest,
      {
        broker: d.broker,
        policy: p,
        mapper: {
          tool: () => mcpCall("stripe", "refund"),
          ctx: () => ({ threadId: "t", turnId: "u" }),
          toolItemId: () => "tool-1",
        } as unknown as AcpEventMapper,
        cwd,
        mcpServers: [],
        trustedServers: ["agent-rishi"],
      },
    );
    await new Promise((r) => setTimeout(r, 0));
    const [card] = d.open();
    expect(card?.actionKind).toBeUndefined();
    p.setToolKinds(RULES);
    const id = card?.requestId as string;
    // Neither the session nor anyone but the owner: refused, and the card stays open.
    expect(() => d.broker.respond(id, { kind: "approval", decision: "allow_session" })).toThrow(
      expect.objectContaining({ code: "invalid_answer" }),
    );
    expect(() =>
      d.broker.respond(id, { kind: "approval", decision: "allow_once", decidedBy: "pm" }),
    ).toThrow(expect.objectContaining({ code: "invalid_answer" }));
    expect(d.broker.has(id)).toBe(true);
    d.broker.respond(id, { kind: "approval", decision: "allow_once" });
    expect(await result).toEqual({ outcome: { outcome: "selected", optionId: "once" } });
  });
});

describe("which providers enforce declared kinds", () => {
  it("Claude Code does; the others run nothing while any are declared", () => {
    expect(new ClaudeAdapter().capabilities().toolKinds).toBe(true);
    for (const adapter of [
      new GeminiAdapter(),
      new CodexAdapter(),
      new OpenCodeAdapter(),
      new AntigravityAdapter(),
      new CursorAdapter(),
    ]) {
      expect(adapter.capabilities().toolKinds ?? false).toBe(false);
    }
  });
});

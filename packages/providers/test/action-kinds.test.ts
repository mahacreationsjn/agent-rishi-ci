import {
  changeToolKinds,
  type ItemOf,
  qualifiedToolKind,
  type ToolKindRule,
  ToolKindRules,
  toolKindOf,
  toolKindRules,
  toolKindsDigest,
} from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { ApprovalBroker, ownersOnly } from "../src/approvals";
import { ClaudePolicy } from "../src/claude/permissions";

/** Policy action kinds (`docs/foundation.md` §7, F9a). */

const RULES: ToolKindRule[] = [
  { server: "stripe", tool: "*", kind: "money" },
  { server: "stripe", tool: "list_charges", kind: "destructive" },
  { server: "mail", tool: "send_email", kind: "outbound-message" },
];

describe("tool kind rules", () => {
  it("match Claude Code's name for a server whose name it rewrites", () => {
    const rules = [{ server: "my.mail server", tool: "send", kind: "outbound-message" as const }];
    expect(qualifiedToolKind(rules, "mcp__my_mail_server__send")).toMatchObject({
      kind: "outbound-message",
      tool: "send",
    });
  });

  it("match a tool exactly, else its server's every-tool rule; never Agent Rishi's own", () => {
    expect(toolKindOf(RULES, "stripe", "refund")).toBe("money");
    expect(toolKindOf(RULES, "stripe", "list_charges")).toBe("destructive");
    expect(toolKindOf(RULES, "mail", "send_email")).toBe("outbound-message");
    expect(toolKindOf(RULES, "mail", "read_inbox")).toBeNull();
    expect(toolKindOf(RULES, "Mail", "send_email")).toBeNull();
    expect(
      toolKindOf([{ server: "agent-rishi", tool: "*", kind: "publish" }], "agent-rishi", "x"),
    ).toBeNull();
  });

  it("match a CLI's joined name on each rule's own server, `__` in it or not", () => {
    const rules: ToolKindRule[] = [
      { server: "team__mail", tool: "send_email", kind: "outbound-message" },
      { server: "team", tool: "*", kind: "publish" },
      { server: "team__pay", tool: "*", kind: "money" },
      { server: "agent", tool: "*", kind: "deploy" },
    ];
    expect(qualifiedToolKind(rules, "mcp__team__mail__send_email")).toMatchObject({
      kind: "outbound-message",
      server: "team__mail",
      tool: "send_email",
    });
    // Without a rule for the tool, the longest server whose `*` fits.
    expect(qualifiedToolKind(rules, "mcp__team__pay__refund")).toMatchObject({
      kind: "money",
      server: "team__pay",
    });
    expect(qualifiedToolKind(rules, "mcp__team__mail__read")?.kind).toBe("publish");
    expect(qualifiedToolKind(rules, "mcp__agent-rishi__finish")).toBeNull();
    // A third-party server whose name starts like Agent Rishi's own is still matched.
    expect(
      qualifiedToolKind(
        [{ server: "agent-rishi__mail", tool: "send", kind: "outbound-message" }],
        "mcp__agent-rishi__mail__send",
      )?.kind,
    ).toBe("outbound-message");
    // The joined name can't tell `team`'s `mail__x` from `team__mail`'s `x`: `team/*`
    // covers both, so it asks more, never less.
    expect(qualifiedToolKind(rules, "mcp__team__other__x")?.kind).toBe("publish");
    expect(qualifiedToolKind(rules, "mcp__team__")).toBeNull();
    expect(qualifiedToolKind(rules, "Bash")).toBeNull();
  });

  it("fingerprint the same rules alike, and any change differently", () => {
    expect(toolKindsDigest(RULES)).toBe(toolKindsDigest(RULES.map((r) => ({ ...r }))));
    expect(toolKindsDigest([])).not.toBe(toolKindsDigest(RULES));
    expect(toolKindsDigest(RULES)).not.toBe(
      toolKindsDigest([{ ...RULES[0], kind: "publish" } as ToolKindRule, ...RULES.slice(1)]),
    );
  });

  it("change one at a time on the stored list, keeping what the loose reading leaves out", () => {
    const stored: unknown[] = [RULES[0], { server: "x" }, RULES[2]];
    expect(changeToolKinds(stored, { add: RULES[1] as ToolKindRule })).toEqual([
      ...stored,
      RULES[1],
    ]);
    expect(() => changeToolKinds(stored, { add: RULES[0] as ToolKindRule })).toThrow(
      expect.objectContaining({ code: "tool_kind_exists" }),
    );
    expect(changeToolKinds(stored, { remove: { server: "stripe", tool: "*" } })).toEqual([
      { server: "x" },
      RULES[2],
    ]);
    // Past the 500 the editor shows, a removal keeps the rest.
    const many = Array.from({ length: 501 }, (_, i) => ({
      server: `s${i}`,
      tool: "*",
      kind: "money",
    }));
    const left = changeToolKinds(many, { remove: { server: "s0", tool: "*" } });
    expect(left).toHaveLength(500);
    expect(left.at(-1)).toEqual(many[500]);
    expect(() =>
      changeToolKinds(many, { add: { server: "new", tool: "*", kind: "money" } }),
    ).toThrow(expect.objectContaining({ code: "invalid_tool_kinds" }));
  });

  it("are read loosely from the file but checked strictly when saved", () => {
    expect(
      toolKindRules([RULES[0], { server: "x" }, RULES[0], 42, { ...RULES[2], kind: "spam" }]),
    ).toEqual([RULES[0]]);
    expect(ToolKindRules.safeParse(RULES).success).toBe(true);
    expect(ToolKindRules.safeParse([RULES[0], RULES[0]]).success).toBe(false);
    expect(
      ToolKindRules.safeParse([{ server: "agent-rishi", tool: "x", kind: "money" }]).success,
    ).toBe(false);
  });
});

describe("an approval of a declared kind", () => {
  const item = {
    id: "a1",
    kind: "approval_request",
    status: "in_progress",
    requestId: "r1",
    action: "tool",
    title: "Use stripe: refund",
    options: ["allow_once", "deny"],
    actionKind: "money",
  } as ItemOf<"approval_request">;

  it("is the owner's alone, one call at a time; anyone may deny it", () => {
    const approve = (
      decision: "allow_once" | "allow_session",
      decidedBy?: "user" | "pm" | "policy",
    ) => ownersOnly(item, { kind: "approval", decision, ...(decidedBy ? { decidedBy } : {}) });
    expect(approve("allow_once")).toBeUndefined();
    expect(approve("allow_once", "user")).toBeUndefined();
    expect(approve("allow_once", "pm")).toMatch(/Only the owner/);
    expect(approve("allow_once", "policy")).toMatch(/Only the owner/);
    expect(approve("allow_session")).toMatch(/one call at a time/);
    expect(ownersOnly(item, { kind: "approval", decision: "deny", decidedBy: "policy" })).toBe(
      undefined,
    );
    expect(
      ownersOnly(
        { ...item, actionKind: undefined },
        { kind: "approval", decision: "allow_session", decidedBy: "pm" },
      ),
    ).toBe(undefined);
  });

  it("stays open when the broker is sent an approval it can't take", async () => {
    const broker = new ApprovalBroker(() => {});
    const answer = broker.request({ threadId: "t", turnId: "u" }, item);
    expect(() => broker.respond("r1", { kind: "approval", decision: "allow_session" })).toThrow(
      expect.objectContaining({ code: "invalid_answer" }),
    );
    expect(broker.has("r1")).toBe(true);
    broker.respond("r1", { kind: "approval", decision: "allow_once" });
    await expect(answer).resolves.toMatchObject({ decision: "allow_once" });
  });
});

describe("Claude: a declared MCP tool", () => {
  const ctx = {
    cwd: "/work/repo",
    platform: "linux" as const,
    home: "/home/me",
    tempRoots: ["/tmp"],
  };

  it("asks at Full, whatever the session allowed before, and is never remembered", () => {
    const p = new ClaudePolicy("full", ctx);
    expect(p.gate("mcp__stripe__refund", {}).ask).toBe(false);
    p.allowForSession("mcp__stripe__refund", {});
    p.setToolKinds(RULES);
    expect(p.gate("mcp__stripe__refund", {})).toMatchObject({
      ask: true,
      action: "tool",
      kind: "money",
    });
    p.allowForSession("mcp__stripe__refund", {});
    expect(p.needsUser("mcp__stripe__refund", {})).toMatchObject({ ask: true, kind: "money" });
    // Agent Rishi's own tools, and undeclared ones, are as before.
    expect(p.gate("mcp__agent-rishi__create_pull_request", {}).ask).toBe(false);
    expect(p.gate("mcp__mail__read_inbox", {}).ask).toBe(false);
    p.setToolKinds([]);
    expect(p.gate("mcp__stripe__refund", {}).ask).toBe(false);
  });
});

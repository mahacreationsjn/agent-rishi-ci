import {
  type ItemOf,
  type ItemRecord,
  StartSessionResponse,
  type ToolKindRule,
} from "@agent-rishi/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Harness, startHarness, waitUntil } from "./support/harness";

/** Policy action kinds (`docs/foundation.md` §7, F9a), end to end through the Fake provider. */

let h: Harness;

beforeAll(async () => {
  h = await startHarness();
});

afterAll(async () => {
  await h?.close();
});

const MAIL: ToolKindRule = { server: "mail", tool: "send_email", kind: "outbound-message" };

async function items(id: string): Promise<ItemRecord[]> {
  const d = await h.detail(id);
  const root = encodeURIComponent(d.session.rootThreadId as string);
  const page = await h.api("GET", `/sessions/${id}/threads/${root}/items?limit=500`);
  return (page.body as { items: ItemRecord[] }).items;
}

const approvals = (records: ItemRecord[]) =>
  records.flatMap((r) => (r.item.kind === "approval_request" ? [r.item] : []));
const mailCalls = (records: ItemRecord[]) =>
  records.flatMap((r) =>
    r.item.kind === "tool_call" && r.item.toolName === "mcp__mail__send_email" ? [r.item] : [],
  );

async function status(id: string, want: string): Promise<void> {
  await waitUntil(async () => ((await h.detail(id)).session.status === want ? true : undefined));
}

async function start(text: string): Promise<string> {
  const started = StartSessionResponse.parse(
    (
      await h.api("POST", "/sessions", {
        projectId: h.projectId,
        provider: "fake",
        purpose: "Mail the team",
        autonomy: "full",
        input: { text },
      })
    ).body,
  );
  if (started.status !== "started") throw new Error(`not started: ${started.status}`);
  return started.sessionId;
}

async function openApproval(id: string): Promise<ItemOf<"approval_request">> {
  await status(id, "waiting");
  const open = approvals(await items(id)).find((a) => a.status === "in_progress");
  if (!open) throw new Error("no open approval");
  return open;
}

describe("settings: the owner's tool kinds", () => {
  it("refuses a change that isn't a valid list, and keeps what was saved", async () => {
    await h.api("PATCH", "/settings", { policy: { toolKinds: [MAIL] } });
    for (const policy of [
      null,
      [],
      { toolKinds: [MAIL], other: true },
      { toolKinds: [MAIL, MAIL] },
      { toolKinds: [{ server: "agent-rishi", tool: "*", kind: "publish" }] },
      { toolKinds: [{ server: "mail", tool: "send_email", kind: "spam" }] },
      { toolKinds: [{ server: "", tool: "x", kind: "money" }] },
    ]) {
      const res = await h.api("PATCH", "/settings", { policy });
      expect([res.status, (res.body as { error?: { code: string } }).error?.code]).toEqual([
        400,
        "invalid_tool_kinds",
      ]);
    }
    const saved = await h.api("GET", "/settings");
    expect((saved.body as { policy: unknown }).policy).toEqual({ toolKinds: [MAIL] });
  });
});

describe("one change at a time", () => {
  it("adds and removes on the stored list, so two editors never save over each other", async () => {
    await h.api("PATCH", "/settings", { policy: { toolKinds: [] } });
    const second: ToolKindRule = { server: "stripe", tool: "*", kind: "money" };
    // Two editors that both loaded the empty list.
    const [a, b] = await Promise.all([
      h.api("POST", "/settings/tool-kinds", { add: MAIL }),
      h.api("POST", "/settings/tool-kinds", { add: second }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const saved = (await h.api("GET", "/settings")).body as { policy: { toolKinds: unknown[] } };
    expect(saved.policy.toolKinds).toHaveLength(2);
    expect(saved.policy.toolKinds).toEqual(expect.arrayContaining([MAIL, second]));

    const again = await h.api("POST", "/settings/tool-kinds", { add: MAIL });
    expect([again.status, (again.body as { error?: { code: string } }).error?.code]).toEqual([
      409,
      "tool_kind_exists",
    ]);
    const bad = await h.api("POST", "/settings/tool-kinds", { add: { ...MAIL, kind: "spam" } });
    expect(bad.status).toBe(400);
    await h.api("POST", "/settings/tool-kinds", { remove: { server: "mail", tool: "send_email" } });
    const after = (await h.api("GET", "/settings")).body as { policy: { toolKinds: unknown[] } };
    expect(after.policy.toolKinds).toEqual([second]);
    await h.api("PATCH", "/settings", { policy: { toolKinds: [] } });
  });
});

describe("a declared tool (§7)", () => {
  it("asks the owner even at Full, takes only a one-time approval from the owner, then runs", async () => {
    await h.api("PATCH", "/settings", { policy: { toolKinds: [MAIL] } });
    const id = await start("mail the team [mail]");
    const ask = await openApproval(id);
    expect(ask).toMatchObject({
      action: "tool",
      actionKind: "outbound-message",
      options: ["allow_once", "deny"],
    });
    expect(ask.reason).toContain("Only you can approve it");
    expect(mailCalls(await items(id))).toEqual([]);

    const respond = (response: unknown) =>
      h.api("POST", `/sessions/${id}/respond`, { requestId: ask.requestId, response });
    for (const refused of [
      { kind: "approval", decision: "allow_session" },
      { kind: "approval", decision: "allow_once", decidedBy: "pm" },
      { kind: "approval", decision: "allow_once", decidedBy: "policy" },
    ]) {
      const res = await respond(refused);
      expect([res.status, (res.body as { error?: { code: string } }).error?.code]).toEqual([
        400,
        "invalid_answer",
      ]);
    }
    // Still waiting: nothing ran.
    expect((await h.detail(id)).session.status).toBe("waiting");
    expect(mailCalls(await items(id))).toEqual([]);

    expect((await respond({ kind: "approval", decision: "allow_once" })).status).toBe(200);
    await status(id, "idle");
    const after = await items(id);
    expect(mailCalls(after).map((c) => c.status)).toEqual(["completed"]);
    expect(approvals(after).find((a) => a.requestId === ask.requestId)).toMatchObject({
      status: "completed",
      decision: "allow_once",
      decidedBy: "user",
    });
  });

  it("follows the rules as they change, from the session's next call", async () => {
    await h.api("PATCH", "/settings", { policy: { toolKinds: [] } });
    const id = await start("mail the team [mail]");
    await status(id, "idle");
    expect(mailCalls(await items(id))).toHaveLength(1);

    // Declared while the session is open: its next call asks.
    await h.api("PATCH", "/settings", {
      policy: { toolKinds: [{ server: "mail", tool: "*", kind: "outbound-message" }] },
    });
    await h.api("POST", `/sessions/${id}/messages`, { input: { text: "again [mail]" } });
    const ask = await openApproval(id);
    expect(ask.actionKind).toBe("outbound-message");
    await h.api("POST", `/sessions/${id}/respond`, {
      requestId: ask.requestId,
      response: { kind: "approval", decision: "deny" },
    });
    await status(id, "idle");
    expect(mailCalls(await items(id))).toHaveLength(1);

    // Cleared: it runs again without asking.
    await h.api("PATCH", "/settings", { policy: { toolKinds: [] } });
    await h.api("POST", `/sessions/${id}/messages`, { input: { text: "once more [mail]" } });
    await status(id, "idle");
    await waitUntil(async () =>
      (await mailCalls(await items(id))).length === 2 ? true : undefined,
    );
    expect(approvals(await items(id)).filter((a) => a.actionKind)).toHaveLength(1);
  });
});

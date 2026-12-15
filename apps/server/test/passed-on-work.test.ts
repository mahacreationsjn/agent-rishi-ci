import type { Item, Notice, Role, UserInput } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import type { NoticeStore } from "../src/services/orchestration/notices";
import { passedOn } from "../src/services/orchestration/passed-on";
import { startHarness, waitUntil } from "./support/harness";

const message = (from: UserInput["from"]): Item => ({
  id: `m-${from}`,
  kind: "user_message",
  status: "completed",
  input: { text: "Do it", attachments: [], ...(from ? { from } : {}) },
});
const updates = (...notices: unknown[]): Item => ({
  id: "n",
  kind: "notice",
  status: "completed",
  level: "info",
  code: "orchestration_notices",
  message: "1 update",
  data: { notices } as never,
});
const notice = (type: Notice["type"], data: Record<string, unknown>) => ({
  id: "x",
  type,
  projectId: "p1",
  target: "pm",
  sessionId: "a1",
  title: "Update",
  createdAt: "2026-12-15T10:00:00.000Z",
  deliveredAt: null,
  data,
});
const finished = (reportTo?: "orchestrator") =>
  notice("session.finished", {
    sessionId: "a1",
    workKey: "request:a",
    purpose: "A",
    startedBy: { kind: "pm", id: "pm1", ...(reportTo ? { reportTo } : {}) },
    summary: "Done",
    outcome: "success",
  });
const reminder = (reportTo?: "orchestrator") =>
  notice("reminder", { note: "Review", requestedBy: "pm1", ...(reportTo ? { reportTo } : {}) });

/** Whether a PM's turn is about work the orchestrator passed on (§8.2). */
describe("passedOn", () => {
  it("is when the orchestrator wrote, and not when the user did", () => {
    expect(passedOn([message("orchestrator")])).toBe(true);
    expect(passedOn([message("user")])).toBe(false);
    expect(passedOn([message(undefined)])).toBe(false);
    expect(passedOn([message("user"), updates(finished("orchestrator"))])).toBe(false);
    expect(passedOn([message("user"), message("orchestrator")])).toBe(true);
  });

  it("follows such work through the turns its updates and wake-ups start", () => {
    expect(passedOn([message(undefined), updates(finished("orchestrator"))])).toBe(true);
    expect(passedOn([message("agent-rishi"), updates(reminder("orchestrator"))])).toBe(true);
    expect(passedOn([message(undefined), updates(finished(), reminder())])).toBe(false);
  });
});

it("reports work back that a PM starts for the orchestrator without saying so", async () => {
  const h = await startHarness({ orchestration: { wake: { debounceMs: 50, maxWaitMs: 300 } } });
  try {
    const { services } = h.server;
    const call = (role: Role, name: string, args: unknown, sessionId: string) =>
      services.tools.call(name, args, {
        role,
        sessionId,
        projectId: h.projectId,
        caller: "mcp",
        signal: new AbortController().signal,
      });
    const orchestrator = await services.orchestration.roles.ensure("orchestrator", null);
    await call(
      "orchestrator",
      "message_pm",
      { projectId: h.projectId, text: "Audit it" },
      orchestrator.id,
    );
    const pm = await waitUntil(() => {
      const s = services.orchestration.roles.find("pm", h.projectId);
      return s?.rootThreadId && services.sessionRepo.latestRootTurnId(s) ? s : undefined;
    });
    await waitUntil(() =>
      services.sessionRepo.rootItems(pm, ["user_message"]).length > 0 ? true : undefined,
    );
    const res = await call("pm", "start_session", { prompt: "Audit", purpose: "Audit" }, pm.id);
    const { sessionId } = JSON.parse(res.text) as { sessionId: string };
    expect(services.sessionRepo.get(sessionId).startedBy.reportTo).toBe("orchestrator");
    await call("pm", "schedule_wakeup", { inMinutes: 5, note: "Review it" }, pm.id);
    const [wakeup] = services.orchestration.reminders.pending("pm", h.projectId);
    expect(wakeup?.data).toMatchObject({ reportTo: "orchestrator" });

    // The project's recent results name each once, not again for the orchestrator's copy.
    await call("agent", "finish", { outcome: "success", summary: "Fine" }, sessionId);
    const store = services.orchestration.notices as NoticeStore;
    await waitUntil(() =>
      store.list({ target: "orchestrator" }).some((n) => n.type === "session.finished")
        ? true
        : undefined,
    );
    const recent = store.recent(h.projectId, ["session.finished"], "2026-01-01T00:00:00.000Z", 20);
    expect(recent.every((n) => n.target === "pm")).toBe(true);
  } finally {
    await h.close();
  }
});

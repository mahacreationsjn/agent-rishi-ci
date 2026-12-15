import type { Role } from "@agent-rishi/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { unchangedSince } from "../src/mcp/tools/shared/unchanged";
import { startHarness, waitUntil } from "./support/harness";

let h: Awaited<ReturnType<typeof startHarness>>;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h?.close());

const call = async (role: Role, name: string, args: unknown, sessionId: string) =>
  (
    await h.server.services.tools.call(name, args, {
      role,
      sessionId,
      projectId: role === "orchestrator" ? null : h.projectId,
      caller: "mcp",
      signal: new AbortController().signal,
    })
  ).text;

it("answers a status asked for again in one line while nothing has changed", async () => {
  for (const [role, tool] of [
    ["orchestrator", "get_overview"],
    ["pm", "get_project_status"],
  ] as const) {
    expect(await call(role, tool, {}, "s1")).toContain("<agent_rishi_status");
    const again = await call(role, tool, {}, "s1");
    expect(again).not.toContain("<agent_rishi_status");
    expect(again).toMatch(/Nothing has changed.*End your turn/s);
    // Another session hasn't seen it.
    expect(await call(role, tool, {}, "s2")).toContain("<agent_rishi_status");
  }
  const started = await h.api("POST", "/sessions", {
    projectId: h.projectId,
    provider: "fake",
    purpose: "Audit",
    workKey: "request:audit",
    input: { text: "audit [approval]" },
  });
  expect(started.status).toBeLessThan(300);
  expect(await call("orchestrator", "get_overview", {}, "s1")).toContain("request:audit");
});

it("gives the whole status again after a while, or when it changed", () => {
  const owner = {};
  const at = 1_000_000;
  expect(unchangedSince(owner, "s", "a", at)).toBeNull();
  expect(unchangedSince(owner, "s", "a", at + 5_000)).toBe(5);
  // Counted from the last whole answer, so a model that keeps asking still gets one.
  expect(unchangedSince(owner, "s", "a", at + 121_000)).toBeNull();
  expect(unchangedSince(owner, "s", "b", at + 122_000)).toBeNull();
  expect(unchangedSince(owner, null, "b", at + 123_000)).toBeNull();
  expect(unchangedSince({}, "s", "b", at + 123_000)).toBeNull();
});

it("tells a PM that the work it wanted to wait for had already ended", async () => {
  const start = async (args: object) =>
    JSON.parse(await call("pm", "start_session", { prompt: "Go", purpose: "Go", ...args }, "pm"));
  const first = await start({ workKey: "request:first" });
  await call("agent", "finish", { outcome: "success", summary: "Fine" }, first.sessionId);
  await waitUntil(() =>
    h.server.services.sessionRepo.get(first.sessionId).status === "idle" ? true : undefined,
  );
  const next = await start({
    workKey: "request:next",
    conflict: { resolution: "wait", behindId: first.sessionId },
  });
  expect(next.status).toBe("started");
  expect(next.note).toMatch(/had already ended/);
  expect(await start({ workKey: "request:other" })).not.toHaveProperty("note");
});

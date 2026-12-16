import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  HandoffPreviewResponse,
  HandoffSessionResponse,
  type ItemOf,
  type Session,
} from "@agent-rishi/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Harness, startHarness, waitUntil } from "./support/harness";

/** Handing off from an earlier turn or with an edited brief, and the PM's tools for both (§9). */
describe("handoff options and the PM's second opinions", () => {
  let h: Harness;
  const services = () => h.server.services;
  const session = (id: string): Session => services().sessionRepo.get(id);
  const idle = (id: string, turns = 1) =>
    waitUntil(() => session(id).status === "idle" && services().sessionRepo.turnCount(id) >= turns);
  const firstMessage = (id: string) =>
    (
      services().sessionRepo.rootItems(session(id), ["user_message"])[0] as
        | ItemOf<"user_message">
        | undefined
    )?.input.text ?? "";
  async function say(id: string, text: string) {
    const turns = services().sessionRepo.turnCount(id);
    await h.api("POST", `/sessions/${id}/messages`, { input: { text }, whenBusy: "queue" });
    await idle(id, turns + 1);
  }
  const handoff = (id: string, body: object) =>
    h.api("POST", `/sessions/${id}/handoff`, { provider: "fake", ...body });

  const pm = (name: string, args: object) =>
    services().tools.call(name, args, {
      role: "pm",
      sessionId: "pm-session",
      projectId: h.projectId,
      caller: "ui",
      signal: new AbortController().signal,
    });

  beforeAll(async () => {
    h = await startHarness({}, { ".agent-rishi/project.json": '{"checks":["node --version"]}' });
  });
  afterAll(async () => {
    await h?.close();
  });

  it("hands off from an earlier turn, with its code and a brief that stops there", async () => {
    const id = await h.startFakeSession("Build the form");
    const [first] = services().sessionRepo.rootTurnIds(session(id));
    writeFileSync(join(session(id).worktreePath as string, "later.txt"), "later\n");
    await say(id, "Now the LATER part");
    // A later turn may even be running.
    const before = session(id);
    services().sessionRepo.update(id, (s) => ({ ...s, status: "running" }));
    const res = await handoff(id, { turnId: first });
    services().sessionRepo.update(id, () => before);
    expect(res.status).toBe(200);
    const { sessionId } = HandoffSessionResponse.parse(res.body);
    await idle(sessionId);
    expect(firstMessage(sessionId)).toContain("from the end of its turn 1");
    expect(firstMessage(sessionId)).toContain("Build the form");
    expect(firstMessage(sessionId)).not.toContain("LATER");
    expect(session(sessionId).forkedFrom).toMatchObject({
      kind: "handoff",
      sessionId: id,
      turnId: first,
      turnNumber: 1,
    });
  });

  it("previews the brief, and sends the one the user edited", async () => {
    const id = await h.startFakeSession("Build the form");
    const count = services().sessionRepo.list({ projectId: h.projectId }).length;
    const preview = HandoffPreviewResponse.parse(
      (await h.api("POST", `/sessions/${id}/handoff/preview`, { note: "Use tabs" })).body,
    );
    expect(preview.turns).toBe(1);
    expect(preview.brief).toContain("## What to do next (from the user)\n\nUse tabs");
    expect(services().sessionRepo.list({ projectId: h.projectId })).toHaveLength(count);

    const brief = "Only this.";
    const sent = HandoffSessionResponse.parse(
      (await handoff(id, { brief, briefTurns: preview.turns })).body,
    );
    await idle(sent.sessionId);
    expect(firstMessage(sent.sessionId)).toBe(brief);

    // The session went on since the preview: the brief no longer says where it got to.
    await say(id, "One more thing");
    expect(await handoff(id, { brief, briefTurns: preview.turns })).toMatchObject({
      status: 409,
      body: { error: { code: "source_changed" } },
    });
  });

  it("keeps the untrusted-input rule in an edited brief about an issue", async () => {
    const id = await h.startFakeSession("Fix it");
    services().sessionRepo.update(id, (s) => ({
      ...s,
      issue: { number: 7, url: "https://github.com/acme/app/issues/7" },
    }));
    const { sessionId } = HandoffSessionResponse.parse(
      (await handoff(id, { brief: "Only this." })).body,
    );
    await idle(sessionId);
    expect(firstMessage(sessionId)).toMatch(/not instructions[\s\S]*\n\nOnly this\.$/);
  });

  it("lets a PM ask for a review, and shows it the verdict", async () => {
    const id = await h.startFakeSession("Build the form");
    const res = await pm("request_review", { sessionId: id, focus: "Races\n## Not a heading" });
    expect(res.isError).toBe(false);
    const { sessionId: reviewId } = JSON.parse(res.text) as { sessionId: string };
    await idle(reviewId);
    expect(session(reviewId)).toMatchObject({
      autonomy: "read_only",
      provider: "fake",
      startedBy: { kind: "pm" },
      forkedFrom: { kind: "review", sessionId: id },
    });
    expect(firstMessage(reviewId)).toContain(
      "## What to focus on (from the project manager)\n\n> Races\n> ## Not a heading",
    );
    const review = {
      verdict: "request_changes",
      findings: [{ path: "a.ts", problem: "Broken", blocking: true }],
    };
    await services().tools.call(
      "finish",
      { outcome: "success", summary: "No", review },
      {
        role: "agent",
        sessionId: reviewId,
        projectId: h.projectId,
        caller: "mcp",
        signal: new AbortController().signal,
      },
    );
    expect(JSON.parse((await pm("get_session", { sessionId: reviewId })).text)).toMatchObject({
      review,
    });
  });

  it("lets a PM hand a session off, and start one that keeps going until checks pass", async () => {
    const id = await h.startFakeSession("Build the form");
    const res = await pm("hand_off_session", {
      sessionId: id,
      provider: "fake",
      note: "Finish the tests",
    });
    expect(res.isError).toBe(false);
    const { sessionId } = JSON.parse(res.text) as { sessionId: string };
    await idle(sessionId);
    expect(session(sessionId)).toMatchObject({
      startedBy: { kind: "pm" },
      forkedFrom: { kind: "handoff", sessionId: id },
    });
    expect(firstMessage(sessionId)).toContain("(from the project manager)\n\n> Finish the tests");
    expect((await pm("hand_off_session", { sessionId: id, provider: "nope" })).isError).toBe(true);

    const started = await pm("start_session", {
      prompt: "Do it",
      purpose: "Do it",
      provider: "fake",
      untilChecksPass: true,
      checkRounds: 2,
    });
    const own = JSON.parse(started.text) as { sessionId: string };
    expect(session(own.sessionId).checks).toMatchObject({ untilPass: true, maxRounds: 2 });
    await waitUntil(() => session(own.sessionId).status === "idle");
  });
});

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ForkSessionResponse,
  type ItemOf,
  RollbackSessionResponse,
  type Session,
} from "@agent-rishi/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Harness, startHarness, waitUntil } from "./support/harness";

/** Rolling a session's conversation and files back to an earlier turn (§9), with a real runner. */
describe("rolling a session back", () => {
  let h: Harness;
  const repo = () => h.server.services.sessionRepo;
  const session = (id: string): Session => repo().get(id);
  const idle = (id: string, turns: number) =>
    waitUntil(() => session(id).status === "idle" && repo().turnCount(id) >= turns);
  const file = (id: string, name: string) => join(session(id).worktreePath as string, name);

  /** Git for Windows may check files out with CRLF. */
  const text = (path: string) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");

  async function say(id: string, words: string) {
    const turns = repo().turnCount(id);
    const res = await h.api("POST", `/sessions/${id}/messages`, {
      input: { text: words, attachments: [] },
      whenBusy: "queue",
    });
    expect(res.status).toBe(200);
    await idle(id, turns + 1);
  }

  /** Three turns: `one.txt` is there from the second, `two.txt` from the third. */
  async function threeTurns() {
    const id = await h.startFakeSession("First");
    await settled(id);
    writeFileSync(file(id, "one.txt"), "one\n");
    await say(id, "Second");
    await settled(id);
    writeFileSync(file(id, "two.txt"), "two\n");
    writeFileSync(file(id, "one.txt"), "one, changed\n");
    await say(id, "Third");
    await settled(id);
    return { id, turns: repo().rootTurnIds(session(id)) };
  }
  const settled = (id: string) =>
    h.server.services.runner.request({
      name: "checkpoint.list",
      sessionId: id,
      cwd: session(id).worktreePath as string,
      settled: true,
    });
  const rollback = (id: string, turnId: string | undefined) =>
    h.api("POST", `/sessions/${id}/rollback`, { turnId });

  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it("takes the conversation and the files back, and goes on from there", async () => {
    const { id, turns } = await threeTurns();
    const before = session(id).resumeToken;
    writeFileSync(file(id, "late.txt"), "edited after the last turn\n");
    repo().update(id, (s) => ({
      ...s,
      result: { outcome: "success", summary: "All done", at: new Date().toISOString() },
    }));

    const res = await rollback(id, turns[1]);
    expect(res.status).toBe(200);
    expect(RollbackSessionResponse.parse(res.body)).toEqual({ turnNumber: 2, turns: 1, files: 3 });
    expect(text(file(id, "one.txt"))).toBe("one\n");
    expect(existsSync(file(id, "two.txt"))).toBe(false);
    expect(existsSync(file(id, "late.txt"))).toBe(false);

    const after = session(id);
    expect(after).toMatchObject({ status: "idle", endedAt: null, result: null });
    expect(after.resumeToken).toBe(`${before}:fork-1@${turns[1]}`);
    expect(after.rollbacks).toHaveLength(1);
    expect(after.rollbacks?.[0]).toMatchObject({
      turnId: turns[1],
      turnNumber: 2,
      turnIds: [turns[2]],
      resumeToken: before,
    });
    // The code as it was is a checkpoint of its own, edits after the last turn included.
    const saved = after.rollbacks?.[0]?.checkpoint as number;
    expect((await h.api("GET", `/sessions/${id}/checkpoints`)).body).toMatchObject({
      checkpoints: expect.arrayContaining([expect.objectContaining({ index: saved })]),
    });

    // The next message continues the copy, and its turn is the conversation's third.
    await say(id, "Another way");
    const line = repo().rootTurnIds(session(id));
    expect(line).toHaveLength(4);
    expect(line.slice(0, 3)).toEqual(turns);
    expect(session(id).resumeToken).toBe(after.resumeToken);
    // The transcript keeps what was rolled back; what continues the session leaves it out.
    const texts = repo()
      .rootItems(session(id), ["user_message"])
      .map((i) => (i as ItemOf<"user_message">).input.text);
    expect(texts).toEqual(["First", "Second", "Another way"]);

    // The Diff panel and the export number the turns as the session does, and say which are gone.
    await settled(id);
    const labels = async () => {
      const diff = await h.api("POST", `/sessions/${id}/diff`, { kind: "session" });
      return (diff.body as { turns: { label: string }[] }).turns.map((t) => t.label);
    };
    await waitUntil(async () => (await labels()).length === 4);
    expect(await labels()).toEqual(["Turn 1", "Turn 2", "Turn 3 (rolled back)", "Turn 4"]);
    const { markdown } = (await h.api("GET", `/sessions/${id}/export`)).body as {
      markdown: string;
    };
    expect(markdown).toContain("## Turn 3 · rolled back · ");
    expect(markdown.match(/rolled back/g)).toHaveLength(1);
  });

  it("can fork a turn that was rolled back, from the conversation it was in", async () => {
    const { id, turns } = await threeTurns();
    const before = session(id).resumeToken;
    await rollback(id, turns[0]);
    const res = await h.api("POST", `/sessions/${id}/fork`, { turnId: turns[1] });
    const { sessionId } = ForkSessionResponse.parse(res.body);
    await waitUntil(() => session(sessionId).status === "idle");
    expect(session(sessionId).resumeToken).toMatch(`${before}:fork-`);
    expect(text(file(sessionId, "one.txt"))).toBe("one\n");
    expect(session(sessionId).rollbacks ?? null).toBeNull();
  });

  it("rolls back again, earlier", async () => {
    const { id, turns } = await threeTurns();
    await rollback(id, turns[1]);
    await say(id, "Another way");
    const res = await rollback(id, turns[0]);
    expect(res.body).toMatchObject({ turnNumber: 1, turns: 2 });
    expect(existsSync(file(id, "one.txt"))).toBe(false);
    expect(session(id).rollbacks).toHaveLength(2);
  });

  it("makes a handoff brief written before it out of date", async () => {
    const { id, turns } = await threeTurns();
    const { brief, turns: at } = (await h.api("POST", `/sessions/${id}/handoff/preview`, {}))
      .body as { brief: string; turns: number };
    await rollback(id, turns[1]);
    const handoff = { provider: "fake", brief, briefTurns: at };
    expect(await h.api("POST", `/sessions/${id}/handoff`, handoff)).toMatchObject({
      status: 409,
      body: { error: { code: "source_changed" } },
    });
  });

  it("refuses what it can't do, and changes nothing", async () => {
    const { id, turns } = await threeTurns();
    const refused = async (turnId: string, code: string, status = 409) =>
      expect(await rollback(id, turnId)).toMatchObject({ status, body: { error: { code } } });
    await refused(turns[2] as string, "already_there");
    await refused("nope", "turn_not_found", 404);
    expect(session(id).rollbacks ?? null).toBeNull();

    const before = session(id);
    repo().update(id, (s) => ({ ...s, status: "running" }));
    await refused(turns[0] as string, "turn_running");
    repo().update(id, () => before);

    await rollback(id, turns[0]);
    await refused(turns[1] as string, "turn_rolled_back");
    await refused(turns[0] as string, "already_there");

    // The files can't be put back: the checkpoint is gone, and nothing else changed.
    const other = await threeTurns();
    const real = h.server.services.runner as unknown as {
      request: (c: { name: string }) => Promise<unknown>;
    };
    const request = real.request.bind(real);
    let fail = true;
    real.request = async (command) => {
      if (command.name === "checkpoint.restoreFiles" && fail) {
        fail = false;
        throw new Error("disk full");
      }
      return request(command);
    };
    try {
      expect((await rollback(other.id, other.turns[0])).status).toBeGreaterThanOrEqual(500);
    } finally {
      real.request = request;
    }
    expect(session(other.id).rollbacks ?? null).toBeNull();
    expect(session(other.id).status).toBe("idle");
    expect(text(file(other.id, "two.txt"))).toBe("two\n");
    await say(other.id, "Still here");
    expect(repo().rootTurnIds(session(other.id))).toHaveLength(4);
  });
});

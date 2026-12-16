import type { AgentEvent, Session, SessionRollback } from "@agent-rishi/contracts";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { TurnActions } from "@/components/thread/fork-from-here";
import { handoffTurns } from "@/components/thread/handoff-turn-field";
import { createMockClient } from "@/lib/api/mock";
import { forkBlocked, rollbackBlocked } from "@/lib/session-availability";
import { applyAgentEvent, emptyTranscript } from "@/lib/transcript/reducer";
import {
  buildTimeline,
  foldOfItem,
  latestFollowups,
  type TimelineRow,
} from "@/lib/transcript/timeline";
import { renderWithClient } from "./utils";

const toast = vi.hoisted(() =>
  Object.assign(vi.fn(), { loading: vi.fn(), success: vi.fn(), error: vi.fn() }),
);
vi.mock("sonner", () => ({ toast }));

const T = "t-root";

/** Four turns, each a message and follow-ups. */
function transcript() {
  const events = ["a", "b", "c", "d"].flatMap((id): AgentEvent[] => [
    { type: "turn.started", threadId: T, turnId: id },
    {
      type: "item.completed",
      threadId: T,
      turnId: id,
      item: {
        id: `m-${id}`,
        kind: "user_message",
        status: "completed",
        input: { text: `Message ${id}`, attachments: [] },
      },
    },
    {
      type: "item.completed",
      threadId: T,
      turnId: id,
      item: {
        id: `f-${id}`,
        kind: "followups",
        source: "agent",
        status: "completed",
        suggestions: [{ prompt: `After ${id}` }],
      },
    },
    { type: "turn.completed", threadId: T, turnId: id, forkPoint: id },
  ]);
  let state = applyAgentEvent(emptyTranscript("s1"), {
    type: "thread.started",
    thread: { id: T },
  } as AgentEvent);
  for (const event of events) state = applyAgentEvent(state, event);
  return state;
}
const keys = (rows: TimelineRow[]) => rows.map((r) => r.key);

describe("turns that were rolled back", () => {
  const state = transcript();

  it("fold into one row, which opens to show them", () => {
    const turns = new Set(["b", "c"]);
    const rows = buildTimeline(state, T, { turns });
    expect(keys(rows)).toEqual(["m-a", "end:a", "rolled:b", "m-d", "end:d"]);
    expect(rows[2]).toMatchObject({ type: "rolled-back", turns: 2, open: false });

    const open = buildTimeline(state, T, { turns, open: new Set(["rolled:b"]) });
    expect(keys(open)).toEqual([
      "m-a",
      "end:a",
      "rolled:b",
      "m-b",
      "end:b",
      "m-c",
      "end:c",
      "m-d",
      "end:d",
    ]);
    expect(open.filter((r) => r.rolledBack).map((r) => r.key)).toEqual([
      "m-b",
      "end:b",
      "m-c",
      "end:c",
    ]);
  });

  it("keep their places when several runs of turns are folded", () => {
    const rows = buildTimeline(state, T, {
      turns: new Set(["b", "d"]),
      open: new Set(["rolled:d"]),
    });
    expect(keys(rows)).toEqual([
      "m-a",
      "end:a",
      "rolled:b",
      "m-c",
      "end:c",
      "rolled:d",
      "m-d",
      "end:d",
    ]);
  });

  it("are not the latest turn, and their follow-ups aren't offered", () => {
    const turns = new Set(["c", "d"]);
    const ends = buildTimeline(state, T, { turns }).flatMap((r) =>
      r.type === "turn-end" ? [[r.turn.id, r.latest]] : [],
    );
    expect(ends).toEqual([
      ["a", false],
      ["b", true],
    ]);
    expect(latestFollowups(state, T, turns)).toEqual([{ prompt: "After b" }]);
  });

  it("are found by a search hit inside them", () => {
    const turns = new Set(["b", "c"]);
    expect(foldOfItem(state, T, turns, "m-c")).toBe("rolled:b");
    expect(foldOfItem(state, T, turns, "m-d")).toBeNull();
  });

  it("can't be handed off from, and neither can the latest", () => {
    const rollbacks = [{ turnIds: ["c"] }] as unknown as SessionRollback[];
    const session = { rootThreadId: T, rollbacks } as Session;
    expect(handoffTurns({ ...state, rootThreadId: T }, session)).toEqual([
      { id: "b", label: "After “Message b”" },
      { id: "a", label: "After “Message a”" },
    ]);
  });
});

describe("Roll back to here", () => {
  const row = (latest: boolean, rolledBack = false) =>
    ({
      key: "end:u1",
      type: "turn-end",
      filesChanged: 0,
      durationMs: null,
      latest,
      rolledBack,
      turn: {
        id: "u1",
        threadId: "t-root",
        status: "completed",
        startedAt: "2026-11-12T10:00:00.000Z",
        completedAt: "2026-11-12T10:01:00.000Z",
        error: null,
        forkPoint: "u1",
      },
    }) as unknown as Extract<TimelineRow, { type: "turn-end" }>;

  /** `s-search`, idle, as a session with a conversation and a worktree. */
  function idleClient(patch: Partial<Session> = {}) {
    const base = createMockClient();
    return {
      ...base,
      getSnapshot: async () => {
        const snapshot = await base.getSnapshot();
        return {
          ...snapshot,
          sessions: snapshot.sessions.map((s) =>
            s.id === "s-search"
              ? {
                  ...s,
                  status: "idle" as const,
                  rootThreadId: "t-root",
                  resumeToken: "r",
                  worktreePath: "/wt/search",
                  ...patch,
                }
              : s,
          ),
        };
      },
    };
  }

  it("asks first, then rolls the session back", async () => {
    const user = userEvent.setup();
    const client = idleClient();
    const rollback = vi.fn(async () => ({ turnNumber: 1, turns: 2, files: 3 }));
    renderWithClient(
      <TurnActions sessionId="s-search" row={row(false)} />,
      { ...client, rollbackSession: rollback },
      { withRouter: true },
    );
    await user.click(await screen.findByRole("button", { name: "Roll back to here" }));
    const dialog = await screen.findByTestId("rollback-dialog");
    expect(dialog.textContent).toMatch(/undoes your own edits/);
    expect(rollback).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Roll back" }));
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(rollback).toHaveBeenCalledWith("s-search", "u1");
    expect(toast.success).toHaveBeenCalledWith("Rolled back 2 turns", expect.anything());
  });

  it("isn't offered on the latest turn or on one already rolled back", async () => {
    renderWithClient(
      <>
        <TurnActions sessionId="s-search" row={row(true)} />
        <TurnActions sessionId="s-search" row={row(false, true)} />
      </>,
      idleClient(),
      { withRouter: true },
    );
    expect(await screen.findAllByRole("button", { name: "Fork from here" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Roll back to here" })).toBeNull();
  });

  it("waits for a running turn, while an earlier turn can still be forked", () => {
    const session = {
      status: "running",
      role: "agent",
      resumeToken: "r",
      branch: "b",
      worktreePath: "/wt",
    } as Session;
    expect(rollbackBlocked(session)).toMatch(/running turn/);
    expect(forkBlocked(session)).toMatch(/running turn/);
    expect(forkBlocked(session, undefined, true)).toBeNull();
  });
});

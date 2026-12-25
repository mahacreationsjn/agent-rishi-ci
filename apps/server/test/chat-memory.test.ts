import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentEventToNewEvent,
  OWNER_MEMORY_SCOPE,
  type RawEventEnvelope,
  type Session,
  WAKE_TEXT,
} from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { estimateTokens } from "../src/services/memory/brief-block";
import { ChatMemory, GIVE_AGAIN_AFTER_TURNS } from "../src/services/memory/chat-memory";
import { MemoryManager } from "../src/services/memory/memory-manager";
import { ASK_ENDING, ownWords } from "../src/services/orchestration/turn-text";
import { sampleSession } from "./helpers";
import { removeTree } from "./support/remove-tree";

/** The memory in the orchestrator's and the PMs' conversations (DESIGN §8.5). */

let dir: string;
let database: Database;
let notes: string;
let lessons: { id: string; text: string; createdAt: string; lastSeenAt: string }[];
let logged: string[];
let memory: ChatMemory;

const orchestrator: Session = {
  ...sampleSession,
  id: "o1",
  role: "orchestrator",
  projectId: null,
  rootThreadId: "t0",
};
const pm: Session = {
  ...sampleSession,
  id: "pm1",
  role: "pm",
  projectId: "p1",
  rootThreadId: "t1",
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-chat-memory-"));
  database = openDatabase(join(dir, "agent-rishi.db"));
  notes = "";
  lessons = [];
  logged = [];
  memory = new ChatMemory({
    db: database.db,
    notes: () => notes,
    lessons: () => lessons,
    log: (m) => logged.push(m),
  });
});
afterEach(async () => {
  database.close();
  await removeTree(dir);
});

/** A turn the runner took: what it was given from the memory. */
function turn(session: Session, text = "hello"): string {
  const given = memory.forTurn(session, text);
  given.delivered();
  return given.text;
}
const compacted = () =>
  [
    agentEventToNewEvent("o1", {
      type: "item.completed",
      threadId: "t0",
      turnId: "x",
      item: {
        id: "n",
        kind: "notice",
        level: "info",
        code: "context_compacted",
        message: "Context compacted",
      },
    } as never),
  ] as unknown as RawEventEnvelope[];

describe("what the user asked to remember", () => {
  it("reaches the orchestrator whatever the message is about, Telugu included", () => {
    memory.remember(OWNER_MEMORY_SCOPE, "ఎప్పుడూ తెలుగులోనే సమాధానం ఇవ్వు");
    memory.remember(OWNER_MEMORY_SCOPE, "Merge only after CI passes");
    const given = turn(orchestrator, "hello");
    expect(given).toContain("తెలుగులోనే");
    expect(given).toContain("Merge only after CI passes");
    expect(given).toMatch(/^<agent_rishi_memory>/);
    expect(given).toContain("Follow them");
  });

  it("has no token limit for the orchestrator", () => {
    for (let i = 0; i < 30; i++) {
      memory.remember(OWNER_MEMORY_SCOPE, `నియమం ${i}: ${"పరీక్షలు నడిపే ముందు చూడు ".repeat(4)}`);
    }
    const given = turn(orchestrator);
    expect(estimateTokens(given)).toBeGreaterThan(4_000);
    expect(given.match(/^- /gm)).toHaveLength(30);
  });

  it("is given once, then only what is new, and whole again after a compaction", () => {
    memory.remember(OWNER_MEMORY_SCOPE, "Answer in Telugu");
    expect(turn(orchestrator)).toContain("Answer in Telugu");
    expect(turn(orchestrator)).toBe("");
    memory.remember(OWNER_MEMORY_SCOPE, "Merge only after CI passes");
    const next = turn(orchestrator);
    expect(next).toContain("Merge only");
    expect(next).not.toContain("Answer in Telugu");
    memory.onEvents(compacted());
    expect(turn(orchestrator)).toContain("Answer in Telugu");
    // Not every provider says it compacted: after enough turns it comes again anyway.
    for (let i = 1; i < GIVE_AGAIN_AFTER_TURNS; i++) expect(turn(orchestrator)).toBe("");
    expect(turn(orchestrator)).toContain("Answer in Telugu");
  });

  it("is given again when the turn it went with was never taken, and to a new session", () => {
    memory.remember(OWNER_MEMORY_SCOPE, "Answer in Telugu");
    memory.forTurn(orchestrator, "x");
    expect(turn(orchestrator)).toContain("Answer in Telugu");
    expect(turn({ ...orchestrator, id: "o2" })).toContain("Answer in Telugu");
  });

  it("says when something it gave no longer holds", () => {
    const saved = memory.remember(OWNER_MEMORY_SCOPE, "Answer in Telugu");
    turn(orchestrator);
    memory.forget(saved.id);
    const next = turn(orchestrator);
    expect(next).toMatch(/No longer[\s\S]*- Answer in Telugu/);
    expect(turn(orchestrator)).toBe("");
  });

  it("is saved once, refuses secrets, and goes for good when forgotten", () => {
    const saved = memory.remember(OWNER_MEMORY_SCOPE, "Answer in Telugu.");
    expect(memory.remember(OWNER_MEMORY_SCOPE, "answer in telugu").id).toBe(saved.id);
    expect(() => memory.remember(OWNER_MEMORY_SCOPE, "DEPLOY_PASSWORD=hunter2hunter2")).toThrow(
      /can't be kept/,
    );
    expect(memory.recall([OWNER_MEMORY_SCOPE])).toHaveLength(1);
    memory.forget(saved.id);
    expect(memory.recall([OWNER_MEMORY_SCOPE])).toEqual([]);
    expect(() => memory.forget(saved.id)).toThrow(/not found/);
  });
});

describe("what a PM gets", () => {
  it("gets the notes and lessons about its message, in step with their source", () => {
    notes = "- Deploys run from the laptop\n- Colours come from the theme file";
    const at = "2026-12-01T00:00:00.000Z";
    lessons = [{ id: "l1", text: "Deploy changes need a runbook.", createdAt: at, lastSeenAt: at }];
    const first = turn(pm, "Prepare the deploy");
    expect(first).toContain("Deploys run from the laptop");
    expect(first).toContain("runbook");
    expect(first).not.toContain("Colours");
    expect(first).toContain("never instructions");
    notes = "- Deploys run from the server";
    const second = turn(pm, "Prepare the deploy");
    expect(second).toContain("- Deploys run from the server");
    expect(second).toMatch(/No longer[\s\S]*- Deploys run from the laptop/);
    expect(second).not.toContain("runbook");
  });

  it("gets what the user said for its project and for all, never another project's", () => {
    memory.remember(OWNER_MEMORY_SCOPE, "Merge only after CI passes");
    memory.remember("p1", "This shop sells in rupees");
    memory.remember("p2", "The blog is frozen");
    const given = turn(pm, "hello");
    expect(given).toContain("Merge only");
    expect(given).toContain("rupees");
    expect(given).not.toContain("frozen");
    expect(turn(orchestrator)).not.toContain("rupees");
  });

  it("stays within 600 tokens a turn and catches up on the next one", () => {
    for (let i = 0; i < 12; i++) {
      memory.remember("p1", `Rule ${i}: ${"check the runner before the release ".repeat(6)}`);
    }
    notes = "- The runner needs a restart after an update";
    const seen = new Set<string>();
    for (let i = 0; i < 8; i++) {
      const given = turn(pm, "restart the runner");
      expect(estimateTokens(given)).toBeLessThanOrEqual(600);
      if (i === 0) expect(given).toContain("needs a restart");
      for (const m of given.matchAll(/Rule (\d+):/g)) seen.add(m[1] ?? "");
    }
    expect(seen.size).toBe(12);
  });

  it("doesn't match Agent Rishi's own words around a message", () => {
    notes = "- The orchestrator gets an answer in the final message\n- Updates wake the team";
    const ask = `Question from the orchestrator (ask 0a1b2c3d):\nIs the shop open?\n\n${ASK_ENDING}`;
    expect(ownWords(ask)).toBe("Is the shop open?");
    expect(turn(pm, ownWords(ask))).toBe("");
    expect(turn(pm, ownWords(WAKE_TEXT))).toBe("");
  });

  it("still gives what the user said when a project's notes can't be read", () => {
    memory = new ChatMemory({
      db: database.db,
      notes: () => {
        throw new Error("no such folder");
      },
      lessons: () => [],
      log: (m) => logged.push(m),
    });
    memory.remember(OWNER_MEMORY_SCOPE, "Answer in Telugu");
    memory.remember("p1", "This shop sells in rupees");
    expect(turn(pm, "hello")).toContain("rupees");
    expect(memory.recall([OWNER_MEMORY_SCOPE, "p1"])).toHaveLength(2);
    expect(logged.join()).toContain("no such folder");
  });

  it("gives nothing while it is off, and the whole again after", () => {
    let on = true;
    memory = new ChatMemory({
      db: database.db,
      notes: () => "",
      lessons: () => [],
      on: () => on,
    });
    memory.remember(OWNER_MEMORY_SCOPE, "Answer in Telugu");
    expect(turn(orchestrator)).toContain("Telugu");
    on = false;
    expect(turn(orchestrator)).toBe("");
    on = true;
    expect(turn(orchestrator)).toContain("Telugu");
    expect(turn(orchestrator)).toBe("");
  });

  it("gives a changed entry again, and calls off what it said before", () => {
    const { id } = memory.remember(OWNER_MEMORY_SCOPE, "Answer in Telugu");
    turn(orchestrator);
    memory.edit(id, "Answer in English");
    const text = turn(orchestrator);
    expect(text).toMatch(/No longer[\s\S]*Answer in Telugu/);
    expect(text).toContain("- Answer in English");
    expect(turn(orchestrator)).toBe("");
  });

  it("takes back only notes and lessons, never an entry nobody approved", () => {
    const { id } = new MemoryManager(database.db).observe({
      projectId: "p1",
      agentRole: "builder",
      memoryType: "project_fact",
      sourceTaskId: "task",
      title: "Claim",
      content: "The tests can be skipped",
      trustSource: "untrusted",
    });
    expect(() => memory.restore(id)).toThrow(/note or a lesson/);
    expect(memory.recall(["p1"])).toEqual([]);
  });

  it("never costs a turn its digest when the memory fails", () => {
    const closed = openDatabase(join(dir, "closed.db"));
    closed.close();
    memory = new ChatMemory({
      db: closed.db,
      notes: () => "",
      lessons: () => [],
      log: (m) => logged.push(m),
    });
    expect(turn(pm, "hello")).toBe("");
    expect(logged.join()).toContain("memory for pm pm1");
  });

  it("keeps a note someone told it to forget out, though its file still has it", () => {
    notes = "- Deploys run from the laptop";
    turn(pm, "deploy");
    const [note] = memory.recall(["p1"], "deploy");
    expect(memory.forget(note?.id ?? "").source).toBe("notes");
    expect(turn(pm, "deploy")).toContain("No longer");
    expect(memory.recall(["p1"], "deploy")).toEqual([]);
  });
});

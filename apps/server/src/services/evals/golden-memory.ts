import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GoldenMemory, type GoldenTask } from "@agent-rishi/contracts";
import { openDatabase } from "../../db/client";
import { MemoryManager } from "../memory/memory-manager";
import { cut, TITLE_MAX } from "../memory/sources";
import { WorkMemory } from "../memory/work-memory";
import { DEFAULT_GOLDEN_DATASET_PATH } from "./golden-runner";

/** What the agents of the memory's eval gate are given to remember (docs/evals.md). */
const GOLDEN_MEMORY_PATH = join(dirname(DEFAULT_GOLDEN_DATASET_PATH), "memory.json");
const PROJECT = "golden-tasks";

export function loadGoldenMemory(path = GOLDEN_MEMORY_PATH): GoldenMemory {
  return GoldenMemory.parse(JSON.parse(readFileSync(path, "utf8")) as unknown);
}

/**
 * The block a factory builder's brief would carry of this memory for a task, picked by the code
 * that picks it there (`WorkMemory.forBrief`); empty for none.
 */
export function goldenMemoryBlocks(memory: GoldenMemory): (task: GoldenTask) => string {
  const { db, close } = openDatabase(":memory:");
  try {
    const manager = new MemoryManager(db);
    for (const { from, text } of memory.entries) {
      const entry = manager.observe({
        projectId: PROJECT,
        agentRole: from === "user" ? "orchestrator" : "builder",
        memoryType: "project_fact",
        sourceTaskId: from,
        title: cut(text, TITLE_MAX),
        content: text,
        trustSource: from === "user" ? "owner" : "trusted",
      });
      manager.promote(entry.id, "owner_approval");
    }
  } catch (error) {
    close();
    throw error;
  }
  const work = new WorkMemory({
    manager: new MemoryManager(db),
    sync: () => {},
    on: () => true,
    log: (message) => {
      throw new Error(message);
    },
  });
  return (task) =>
    work.forBrief({ projectId: PROJECT, role: "builder", text: `${task.title} ${task.prompt}` });
}

import { describe, expect, it } from "vitest";
import { goldenMemoryBlocks, loadGoldenMemory } from "../src/services/evals/golden-memory";
import { loadGoldenDataset } from "../src/services/evals/golden-runner";

/** What the agents of the memory's eval gate are given to remember (docs/evals.md). */
const { tasks } = loadGoldenDataset();
const memory = loadGoldenMemory();

describe("the golden tasks' memory", () => {
  it("gives a task what the user said and the notes that share a word with it", () => {
    const blockFor = goldenMemoryBlocks({
      version: 1,
      entries: [
        { from: "user", text: "Keep every change small" },
        { from: "builder", text: "The known_hosts file is written by one helper" },
        { from: "builder", text: "Invoices need the tax table" },
      ],
    });
    const task = { ...tasks[0], title: "Fix known_hosts", prompt: "Its rights are wrong" };
    const block = blockFor(task as (typeof tasks)[number]);
    expect(block).toContain("Keep every change small");
    expect(block).toContain("one helper");
    expect(block).not.toContain("tax table");
  });

  it("never holds a task's answer: the names and files its checks look for", () => {
    const said = memory.entries.map((e) => e.text).join("\n");
    for (const task of tasks) {
      for (const path of task.targetFiles) expect(said).not.toContain(path.split("/").at(-1));
      for (const check of task.gradingChecks) {
        const [file, name] = check.target.split("::");
        if (name) expect(said).not.toContain(name);
        if (file?.includes(".ts")) expect(said).not.toContain(file.split("/").at(-1));
      }
    }
  });

  it("has something for every task", () => {
    const blockFor = goldenMemoryBlocks(memory);
    expect(tasks.filter((t) => blockFor(t) === "").map((t) => t.id)).toEqual([]);
  });
});

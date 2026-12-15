import type { MemoryEntry } from "@agent-rishi/contracts";
import type { MemoryApi } from "../memory-api";
import type { MockWorld } from "./world";

const delay = <T>(value: T, ms = 80): Promise<T> =>
  new Promise((resolve) => setTimeout(() => resolve(structuredClone(value)), ms));

/** The mock server's memory: empty, but for one note per project. */
export function mockMemoryApi(world: MockWorld): MemoryApi {
  const entries = new Map<string, MemoryEntry>();
  let next = 0;
  const nameOf = (id: string | null) =>
    world.snapshot.projects.find((p) => p.id === id)?.name ?? null;
  const change = (id: string, to: Partial<MemoryEntry>) => {
    const entry = entries.get(id);
    if (!entry) throw new Error(`Memory ${id} not found`);
    entries.set(id, { ...entry, ...to });
    return delay({ ...entry, ...to });
  };
  const add = (entry: Pick<MemoryEntry, "id" | "text" | "projectId" | "from">) => {
    const full = {
      ...entry,
      projectName: nameOf(entry.projectId),
      keptOut: false,
      createdAt: new Date().toISOString(),
    };
    entries.set(entry.id, full);
    return full;
  };
  for (const p of world.snapshot.projects) {
    add({
      id: `note-${p.id}`,
      text: "Run the tests before you open a pull request.",
      projectId: p.id,
      from: "notes",
    });
  }
  return {
    list: (projectId) =>
      delay(
        [...entries.values()].filter((e) =>
          projectId ? e.projectId === projectId : e.from === "user",
        ),
      ),
    remember: ({ text, projectId = null }) =>
      delay(add({ id: `memory-${next++}`, text, projectId, from: "user" })),
    edit: (id, { text }) => change(id, { text }),
    async forget(id) {
      if (entries.get(id)?.from === "user") entries.delete(id);
      else await change(id, { keptOut: true });
    },
    restore: (id) => change(id, { keptOut: false }),
  };
}

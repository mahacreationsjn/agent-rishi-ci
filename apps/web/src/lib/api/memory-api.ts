import { type EditMemoryRequest, MemoryEntry, type RememberRequest } from "@agent-rishi/contracts";
import { z } from "zod";
import type { Fetcher } from "./http";

/** `/api/memories` (§8.5). */
export interface MemoryApi {
  /** What the user asked to remember and what waits for them, or one project's whole memory. */
  list(projectId?: string): Promise<MemoryEntry[]>;
  remember(req: RememberRequest): Promise<MemoryEntry>;
  edit(id: string, req: EditMemoryRequest): Promise<MemoryEntry>;
  /** Erases what the user asked to remember, or turns an agent's down; a copy is kept out. */
  forget(id: string): Promise<void>;
  /** Use a note or a lesson again that was kept out. */
  restore(id: string): Promise<MemoryEntry>;
  /** Use what an agent suggested. */
  approve(id: string): Promise<MemoryEntry>;
}

export function httpMemoryApi(http: Fetcher): MemoryApi {
  const one = (id: string) => `/memories/${encodeURIComponent(id)}`;
  const parse = (v: unknown) => MemoryEntry.parse(v);
  return {
    list: (projectId) =>
      http.get(`/memories${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`, (v) =>
        z.array(MemoryEntry).parse(v),
      ),
    remember: (req) => http.post("/memories", req, parse),
    edit: (id, req) => http.call("PATCH", one(id), req, parse),
    async forget(id) {
      await http.call("DELETE", one(id));
    },
    restore: (id) => http.post(`${one(id)}/restore`, undefined, parse),
    approve: (id) => http.post(`${one(id)}/approve`, undefined, parse),
  };
}

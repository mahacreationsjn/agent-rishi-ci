import type { RunnerRecord } from "@agent-rishi/contracts";
import { and, eq, isNull, ne } from "drizzle-orm";
import type { Db } from "../db/client";
import { sessions } from "../db/schema";
import { listRunnerRecords } from "../events/runner-projection";

/**
 * The runner records of WSL and SSH targets (`docs/remote-runners.md` §8). A record's
 * `sandboxRef` says which target the runner is on and where its home is there, so it is found
 * again after a restart, and after the project or the target was given another workspace root.
 */

export function remoteRef(targetId: string, runnerHome: string): string {
  return `${targetId}:${runnerHome}`;
}

export function parseRemoteRef(ref: string): { targetId: string; runnerHome: string } {
  const at = ref.indexOf(":");
  return { targetId: ref.slice(0, at), runnerHome: ref.slice(at + 1) };
}

/** Records of runners on WSL and SSH targets, deleted ones left out; of one target if given. */
export function remoteRecords(
  db: Db,
  targetId?: string,
): (RunnerRecord & { sandboxRef: string })[] {
  return listRunnerRecords(db).flatMap((record) => {
    const { backend, state, sandboxRef } = record;
    if ((backend !== "wsl" && backend !== "ssh") || state === "deleted" || !sandboxRef) return [];
    if (targetId && parseRemoteRef(sandboxRef).targetId !== targetId) return [];
    return [{ ...record, sandboxRef }];
  });
}

/** How many sessions need this runner: shown ones that still have their clone on it. */
export function sessionsOn(db: Db, runnerId: string | null, except = ""): number {
  if (!runnerId) return 0;
  return db
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.runnerId, runnerId),
        isNull(sessions.archivedAt),
        isNull(sessions.worktreeRemovedAt),
        ne(sessions.id, except),
      ),
    )
    .all().length;
}

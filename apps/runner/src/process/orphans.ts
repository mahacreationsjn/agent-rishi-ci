import { type ProcessRow, pathIsInside, programPath } from "./inside";

/**
 * On Linux and macOS, what lost its parent and works in `dir`, a session's own worktree: a server an
 * agent put in the background, whose shell ended before the session did. Such a process is adopted by
 * the system's first process or the user's `systemd`; one whose parent merely can't be seen (a
 * person's SSH login, a `docker exec` shell) names another. Its working directory or its program must
 * be in the folder, which was made for the session at `since`: naming a file there isn't enough.
 */
export function orphansIn(
  dir: string,
  rows: readonly ProcessRow[],
  since: number | null,
): Set<number> {
  const adopters = new Set([1]);
  for (const row of rows) {
    if (programPath(row)?.split("/").pop() === "systemd") adopters.add(row.pid);
  }
  const here = (row: ProcessRow) =>
    [row.cwd, row.exe].some((path) => path !== null && pathIsInside(dir, path, false));
  const early = (row: ProcessRow) =>
    since !== null && row.startedAt !== null && row.startedAt < since;
  return new Set(
    rows.filter((r) => adopters.has(r.ppid) && here(r) && !early(r)).map((r) => r.pid),
  );
}

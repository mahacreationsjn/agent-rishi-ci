import { renameSync } from "node:fs";

/** What Windows answers while another program has the file open. */
const HELD = new Set(["EPERM", "EACCES", "EBUSY"]);
/** The pauses between tries, in milliseconds: about a second together. */
const PAUSES = [10, 20, 40, 80, 150, 300, 400];

/**
 * Move `from` over `to`, which may be there. Windows refuses that while another program (a virus
 * scanner, the search indexer, a backup) has `to` open, usually for some milliseconds, so there
 * it is tried again for about a second. Waits in place: its callers write synchronously.
 */
export function replaceFile(from: string, to: string): void {
  for (const pause of PAUSES) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || !HELD.has(code ?? "")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
    }
  }
  renameSync(from, to);
}

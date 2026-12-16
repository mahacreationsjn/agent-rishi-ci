import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Give this process, and everything it starts, a temp folder of its own that is removed when it
 * exits: many tests leave the folders they make, hundreds in a run, and in WSL `/tmp` is memory.
 *
 * The path is canonical, since the server and runner compare paths after `realpath`: macOS's temp
 * dir is a symlink and Windows CI's an 8.3 short name. It is short too, for Windows' path limit
 * and the length of a socket's name. `os.tmpdir()` reads these variables on every call.
 */
export function useRunTempFolder() {
  const run = mkdtempSync(join(realpathSync.native(tmpdir()), "ar-"));
  for (const name of process.platform === "win32" ? ["TEMP", "TMP"] : ["TMPDIR"]) {
    process.env[name] = run;
  }
  process.on("exit", () => {
    try {
      rmSync(run, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch {
      console.warn(`Some temp files are still in use and were left in ${run}`);
    }
  });
  return run;
}

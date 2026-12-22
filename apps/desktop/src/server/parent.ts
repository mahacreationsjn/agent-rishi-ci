import type { DesktopServerMessage } from "@agent-rishi/contracts";

/**
 * The app's main process, from the server's side: over Node IPC, or the port of the utility
 * process the server runs in on macOS (§17).
 */
export function sendToApp(message: DesktopServerMessage): void {
  if (process.parentPort) process.parentPort.postMessage(message);
  else process.send?.(message);
}

/**
 * `gone`: the app quit or crashed. A utility process is never told: Chromium ends it with the
 * app, which the database and the detached runner stand like any crash.
 */
export function listenToApp(on: { message: (raw: unknown) => void; gone: () => void }): void {
  if (process.parentPort) {
    process.parentPort.on("message", (event) => on.message(event.data));
    return;
  }
  process.on("message", on.message);
  process.on("disconnect", on.gone);
}

/**
 * Server entry for the desktop app (`dist/server.js`), forked by the main process on the
 * Electron binary as Node.js, or in a utility process on macOS (§17). Starts the same server
 * `agent-rishi` runs, with the desktop updater as its self-update host, and talks to the main
 * process over IPC
 * (`DesktopServerMessage` / `DesktopHostMessage`).
 *
 *   server.js --home <dir> [--port <n>] [--fake]
 *
 * Like the CLI entry, it records the package version before anything reads it, so the
 * rest of the bundle is loaded with `import()`.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { sendToApp } from "./parent";

// This manifest also carries managed policy. An unavailable manifest cannot start a server.
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
if (typeof pkg?.version !== "string") throw new Error("The desktop package manifest is invalid");
(globalThis as Record<string, unknown>).__AGENT_RISHI_PACKAGE_VERSION__ = pkg.version;
// Spawns of our own scripts add it back explicitly (`ownNodeEnv`); the user's tools never see it.
delete process.env.ELECTRON_RUN_AS_NODE;
// There is no npm in the app: Claude Code support is fetched from the registry (§17).
process.env.AGENT_RISHI_DEPS_INSTALLER ??= "registry";

const { values } = parseArgs({
  options: {
    home: { type: "string" },
    port: { type: "string", default: "0" },
    fake: { type: "boolean", default: false },
    "restore-newest-backup": { type: "boolean", default: false },
  },
});

import("./serve")
  .then(({ serve }) =>
    serve({
      edition: pkg.agentRishiEdition,
      home: values.home,
      port: Number(values.port),
      fake: values.fake === true,
      restoreNewestBackup: values["restore-newest-backup"] === true,
    }),
  )
  .catch((error: unknown) => {
    const err = error as NodeJS.ErrnoException;
    sendToApp({
      type: "failed",
      message: err instanceof Error ? err.message : String(error),
      code: typeof err?.code === "string" ? err.code : null,
    });
    console.error(error);
    process.exit(1);
  });

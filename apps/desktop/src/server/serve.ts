import { AGENT_RISHI_VERSION, DesktopHostMessage, EditionConfig } from "@agent-rishi/contracts";
import {
  dbBackupDir,
  ensureHome,
  ensureInstallToken,
  resolveHome,
  restoreNewestBackup,
  startServer,
} from "@agent-rishi/server";
import { serverLog } from "./log";
import { listenToApp, sendToApp } from "./parent";
import { IpcDesktopUpdater } from "./update-bridge";

/** How long a server whose app went away gets to close before it exits anyway. */
const ORPHAN_CLOSE_MS = 30_000;

/**
 * Start the server for the desktop app and connect it to the main process: report `ready`,
 * mirror the updater, and close on `shutdown` (with the runner when asked, as `agent-rishi stop`
 * does) or when the main process goes away (the runner keeps running).
 */
export async function serve(opts: {
  edition?: unknown;
  home?: string;
  port: number;
  fake: boolean;
  /** Put the newest database backup in place first (the app's Restore button). */
  restoreNewestBackup?: boolean;
}): Promise<void> {
  const edition = opts.edition === undefined ? undefined : EditionConfig.parse(opts.edition);
  const home = resolveHome(opts.home);
  const paths = ensureHome(home);
  if (opts.restoreNewestBackup) {
    const { restored, setAside, notes } = restoreNewestBackup(paths.db, dbBackupDir(home));
    console.log(
      `server: restored the database from ${restored.name}${setAside ? `; the replaced one is kept as ${setAside}` : ""}`,
    );
    for (const note of notes) console.log(`server: ${note}`);
  }
  const token = ensureInstallToken(paths.token);
  const desktop = new IpcDesktopUpdater(sendToApp, AGENT_RISHI_VERSION);
  let closing = false;

  const server = await startServer({
    port: opts.port,
    dataDir: home,
    token,
    automations: { editionTemplates: edition?.automationTemplates },
    managedModelProfile: edition?.managedModelProfile,
    enableFakeProvider: opts.fake || process.env.AGENT_RISHI_FAKE_PROVIDER === "1",
    onShutdownStart: () => {
      closing = true;
    },
    onShutdownRequest: (exitCode) => {
      console.log(`server: shutdown requested through the API (code ${exitCode})`);
      process.exit(exitCode);
    },
    selfUpdate: {
      source: "desktop",
      restartCommand: "Quit Agent Rishi from the tray and open it again",
      launcherVersion: AGENT_RISHI_VERSION,
      desktop,
      releaseRepository: edition?.releaseRepository,
    },
    log: serverLog(),
  });

  const close = (stopRunner: boolean) => {
    if (closing) return;
    closing = true;
    // Commands still waiting (an install in progress) end with this process, not with an error.
    void server.close({ stopRunner }).then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      },
    );
  };
  listenToApp({
    message: (raw) => {
      const parsed = DesktopHostMessage.safeParse(raw);
      if (!parsed.success) return;
      if (parsed.data.type === "shutdown") close(parsed.data.stopRunner);
      else desktop.handle(parsed.data);
    },
    // The app quit or crashed without asking: close; the runner keeps the agents going. Nobody
    // is left to stop this process if closing hangs, so it exits on its own after a while.
    gone: () => {
      close(false);
      setTimeout(() => process.exit(0), ORPHAN_CLOSE_MS).unref();
    },
  });
  // A signal while already closing means the app gave up waiting: exit now.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      console.log(`server: received ${signal}`);
      if (closing) process.exit(1);
      close(false);
    });
  }

  console.log(`Agent Rishi ${AGENT_RISHI_VERSION} is running at ${server.url}`);
  // Network access (§15.1) works the same as with \`agent-rishi\`: the server moves only its HTTP
  // listener when it is switched, so the app and the runner carry on.
  if (server.network.enabled) {
    for (const address of server.network.addresses()) {
      console.log(`  ${address.label}: ${address.url}`);
    }
  }
  sendToApp({
    type: "ready",
    url: server.url,
    port: server.port,
    launchUrl: server.launchUrl,
    version: AGENT_RISHI_VERSION,
  });
}

/**
 * Agent Rishi desktop app, main process entry (§17).
 *
 *   Agent Rishi [--home <dir>] [--port <n>] [--hidden] [--fake] [agent-rishi://...]
 *
 * One instance per Agent Rishi home: a second launch focuses the first (and hands it a
 * `agent-rishi://` link). The Chromium profile lives in `<home>/desktop`, so an isolated
 * `--home` is a fully separate app (tests rely on this).
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { desktopLinkScheme, EditionConfig } from "@agent-rishi/contracts";
import { app } from "electron";
import { parseLaunchArgs } from "./args";
import { DesktopApp } from "./desktop-app";
import { redactToken } from "./security";
import { homeFiles } from "./server-plan";

// The packager injects a validated config. Dev and the original installer use the shared defaults.
const metadata = app.isPackaged
  ? JSON.parse(readFileSync(join(app.getAppPath(), "package.json"), "utf8"))
  : {};
const edition =
  metadata.agentRishiEdition === undefined ? null : EditionConfig.parse(metadata.agentRishiEdition);
const appId = edition ? `dev.agent-rishi.app.${edition.id}` : "dev.agent-rishi.app";
const defaultHome = edition ? `.agent-rishi-${edition.id}` : undefined;
const scheme = desktopLinkScheme(edition?.id);
const argsFor = (argv: string[]) =>
  parseLaunchArgs(argv.slice(1), undefined, undefined, defaultHome, scheme);
const args = argsFor(process.argv);
app.setName(edition?.name ?? "Agent Rishi");
app.setPath("userData", homeFiles(args.home).desktop);
if (process.platform === "win32") app.setAppUserModelId(appId);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Register `agent-rishi://` only for installed builds; a development run must not take it over.
  if (app.isPackaged) app.setAsDefaultProtocolClient(scheme);
  else if (
    !app.isPackaged &&
    process.env.AGENT_RISHI_REGISTER_PROTOCOL === "1" &&
    process.argv[1]
  ) {
    app.setAsDefaultProtocolClient(scheme, process.execPath, [resolve(process.argv[1])]);
  }

  const desktop = new DesktopApp(args, edition, metadata.agentRishiEditionRelease === true);
  app.on("second-instance", (_event, argv) => desktop.secondInstance(argsFor(argv)));
  // macOS delivers links (also the one that launched the app) through `open-url`.
  app.on("open-url", (event, url) => {
    event.preventDefault();
    desktop.openLink(url);
  });
  app.on("activate", () => desktop.show());
  app.on("before-quit", (event) => desktop.beforeQuit(event));
  // Closing the last window keeps Agent Rishi in the tray; Quit is explicit.
  app.on("window-all-closed", () => {});
  app
    .whenReady()
    .then(() => desktop.start())
    .catch((error: unknown) => {
      console.error(redactToken(String(error)));
      // Quitting during startup (the server stops while the window loads) is not a crash:
      // the quit already under way finishes the job.
      if (!desktop.isQuitting) desktop.startupFailed();
    });
}

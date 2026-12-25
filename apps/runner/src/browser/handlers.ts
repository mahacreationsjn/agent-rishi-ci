import { relative, resolve } from "node:path";
import type {
  RunnerCommand,
  RunnerCommandName,
  RunnerCommandOf,
  RunnerCommandResult,
} from "@agent-rishi/contracts";
import { DiskWorkspace, uploadCopy, WorkspaceFsError } from "@agent-rishi/providers";
import { CommandError } from "../errors";
import * as agent from "./agent";
import * as forms from "./forms";
import type { BrowserManager } from "./manager";
import * as pointer from "./pointer";

export type BrowserCommandName = Extract<RunnerCommandName, `browser.${string}`>;
export type BrowserCommand = RunnerCommandOf<BrowserCommandName>;

type Handlers = {
  [N in BrowserCommandName]: (command: RunnerCommandOf<N>) => Promise<RunnerCommandResult<N>>;
};

export interface BrowserCommandDeps {
  manager: BrowserManager;
  /** Agent Rishi's data folder on this machine, where copies of uploaded files go. */
  home?: string;
}

/**
 * Copies of the workspace files the server checked, for the browser to open instead: what an agent
 * puts in a file's place after the check is never uploaded. A path that no longer leads to the
 * file it named (a link took its place) is refused.
 */
export async function copiesToUpload(
  root: string,
  paths: readonly string[],
  home: string | undefined,
): Promise<string[]> {
  if (!home) throw new CommandError("unavailable", "This runner has no folder for uploads");
  try {
    const workspace = new DiskWorkspace(root, home);
    const copies: string[] = [];
    for (const path of paths) {
      const { real } = workspace.readable(path);
      const inside = relative(resolve(root), resolve(path));
      if (relative(workspace.realRoot, real) !== inside) {
        throw new CommandError("file_not_found", `The file changed after it was checked: ${path}`);
      }
      copies.push(await uploadCopy(real, home));
    }
    return copies;
  } catch (error) {
    if (error instanceof WorkspaceFsError) throw new CommandError(error.code, error.message);
    throw error;
  }
}

/** True for `browser.*` runner commands. */
export function isBrowserCommand(command: RunnerCommand): command is BrowserCommand {
  return command.name.startsWith("browser.");
}

export interface BrowserCommandHandlers {
  handlers: Handlers;
  /** Execute any `browser.*` command. */
  execute(command: BrowserCommand): Promise<RunnerCommandResult<BrowserCommandName>>;
  /** Close a session's context if it has one (session stopped). Never throws. */
  closeSession(sessionId: string): Promise<void>;
}

/**
 * Handlers for the `browser.*` runner commands (§4.3, §12.2). Wire `execute` into the
 * runner's command switch for every command where `isBrowserCommand` is true.
 */
export function createBrowserCommandHandlers(deps: BrowserCommandDeps): BrowserCommandHandlers {
  const { manager } = deps;
  const handlers: Handlers = {
    "browser.open": async (c) => {
      const session = await manager.open(c.sessionId, c.url, c.relay);
      // No browser exposes a CDP endpoint (§12.2): the runner's Chromium has no debugging port.
      return { cdpUrl: null, tabs: session.listTabs(), engine: session.engine };
    },
    "browser.handoff": async (c) => {
      const session = await manager.handoff(c.sessionId, c.tabs, c.cookies);
      return { tabs: session.listTabs() };
    },
    "browser.navigate": (c) => manager.get(c.sessionId).navigate(c.url, c.tabId),
    "browser.close": async (c) => {
      await manager.closeSession(c.sessionId);
      return {};
    },
    "browser.history": async (c) => ({
      url: await manager.get(c.sessionId).history(c.action, c.tabId),
    }),
    "browser.tabs.list": async (c) => {
      const session = manager.get(c.sessionId);
      return { tabs: session.listTabs(), engine: session.engine, dialogs: session.dialogs.list() };
    },
    "browser.tabs.open": async (c) => ({ tab: await manager.get(c.sessionId).openTab(c.url) }),
    "browser.tabs.close": async (c) => {
      await manager.get(c.sessionId).closeTab(c.tabId);
      return {};
    },
    "browser.tabs.activate": async (c) => {
      await manager.get(c.sessionId).activate(c.tabId);
      return {};
    },
    "browser.viewport": async (c) => {
      const applied = await manager.setViewport(c.sessionId, {
        width: c.width,
        height: c.height,
        deviceScaleFactor: c.deviceScaleFactor,
      });
      // Native views follow the desktop panel: viewers fit the frames instead.
      return manager.get(c.sessionId).engine === "native" ? { ...applied, fixed: true } : applied;
    },
    "browser.screencast": async (c) => {
      const { quality, maxWidth, maxHeight, maxFps } = c;
      const session = manager.get(c.sessionId);
      if (c.watching) await session.syncViewport();
      const viewers = await session.screencast.watch(c.viewerId, c.watching, {
        quality,
        maxWidth,
        maxHeight,
        maxFps,
      });
      return { viewers };
    },
    "browser.input": async (c) => {
      await manager.get(c.sessionId).dispatchInput(c.input);
      return {};
    },
    "browser.devServer": async (c) => ({
      tab: await manager.openDevServer(c.sessionId, c.port, c.path),
    }),
    "browser.snapshot": (c) => agent.snapshot(manager.get(c.sessionId), c.tabId),
    "browser.click": (c) => {
      const opts = { tabId: c.tabId, button: c.button, doubleClick: c.doubleClick };
      return agent.click(manager.get(c.sessionId), c.ref, opts);
    },
    "browser.type": (c) => {
      const opts = { tabId: c.tabId, submit: c.submit };
      return agent.type(manager.get(c.sessionId), c.ref, c.text, opts);
    },
    "browser.press": (c) => agent.press(manager.get(c.sessionId), c.key, c.tabId),
    "browser.mouse": ({ name: _name, sessionId, ...command }) =>
      pointer.mouse(manager.get(sessionId), command),
    "browser.select": (c) => forms.select(manager.get(c.sessionId), c.ref, c.values, c.tabId),
    "browser.upload": async (c) => {
      const session = manager.get(c.sessionId);
      const paths = c.root ? await copiesToUpload(c.root, c.paths, deps.home) : c.paths;
      return forms.upload(session, c.ref, paths, c.tabId);
    },
    "browser.screenshot": (c) =>
      agent.screenshot(manager.get(c.sessionId), c.path, {
        tabId: c.tabId,
        fullPage: c.fullPage,
        ref: c.ref,
      }),
    "browser.logs": async (c) => {
      const { logs } = manager.get(c.sessionId);
      const kind = c.kind ?? "all";
      const query = { tabId: c.tabId, since: c.since, limit: c.limit };
      return {
        console: kind === "network" ? [] : logs.consoleEntries(query),
        network: kind === "console" ? [] : logs.networkEntries(query),
      };
    },
    "browser.evaluate": (c) =>
      agent.evaluate(manager.get(c.sessionId), c.expression, manager.evaluateGuard, c.tabId),
    "browser.wait": async (c) => ({ matched: await agent.wait(manager.get(c.sessionId), c) }),
    "browser.dialog": async ({ name: _name, sessionId, ...answer }) => ({
      dialog: await agent.answerDialog(manager.get(sessionId), answer),
    }),
  };

  return {
    handlers,
    execute(command) {
      const handler = handlers[command.name] as (c: BrowserCommand) => Promise<never>;
      return handler(command);
    },
    async closeSession(sessionId) {
      await manager.closeSession(sessionId).catch(() => undefined);
    },
  };
}

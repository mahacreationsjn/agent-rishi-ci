import {
  CreateServerConnectionRequest,
  type DesktopInfo,
  DesktopNotification,
  Id,
  type NativeBrowserBounds,
  NativeBrowserShow,
  type ServerConnection,
  type ServerConnectionRegistry,
  type ServerConnectionStatus,
  UpdateServerConnectionRequest,
} from "@agent-rishi/contracts";
import {
  BrowserWindow,
  dialog,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  Notification,
  shell,
} from "electron";
import { z } from "zod";
import { CHANNELS } from "../shared/channels";
import { createNotifier } from "./notifications";
import { externalUrl, isServerUrl } from "./security";
import { redactedServers } from "./server-bridge";

export interface BridgeHost {
  info: () => DesktopInfo;
  /** The server origin the window may call from, null before it loaded. */
  origin: () => string | null;
  /** The origin of this computer's own server, null before there is one. */
  localOrigin: () => string | null;
  window: () => BrowserWindow | null;
  /** Bring the window up (a notification was clicked). */
  showWindow: () => void;
  setBadge: (count: number) => void;
  icon: string;
  log: (message: string) => void;
  /** Native browser views (§17 Phase 2). */
  browser: {
    show(sessionId: string, bounds: NativeBrowserBounds): void;
    hide(sessionId: string): void;
    capture(sessionId: string): Promise<string | null>;
    inspect(sessionId: string): void;
  };
  /** Client-side server connection registry & switcher (Phase 7). */
  servers?: {
    list(): ServerConnectionRegistry;
    add(input: CreateServerConnectionRequest): ServerConnection;
    update(id: string, patch: UpdateServerConnectionRequest): ServerConnection;
    remove(id: string): { ok: boolean };
    test(
      id: string,
    ): Promise<{ ok: boolean; status: ServerConnectionStatus; error: string | null }>;
    switchTo(
      id: string,
    ): Promise<{ ok: boolean; activeConnectionId: string; error: string | null }>;
  };
}

const PickFolder = z
  .object({ title: z.string().max(200).optional(), defaultPath: z.string().max(4096).optional() })
  .default({});

/**
 * The main-process side of `window.agentRishiDesktop` (§17). Calls are accepted only from the
 * Agent Rishi window showing the server's UI, and every payload is validated. The window may show
 * a remote server's UI, which that server controls: it can list the saved servers and switch
 * between them, but only this computer's own server may change or test them, since that decides
 * where their credentials are sent.
 */
export function registerBridge(host: BridgeHost): void {
  const trusted = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => {
    const origin = host.origin();
    const url = event.senderFrame?.url ?? "";
    const ok = origin !== null && isServerUrl(url, origin);
    if (!ok) host.log(`bridge: ignored a call from ${url || "an unknown frame"}`);
    return ok;
  };

  const local = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => {
    const origin = host.localOrigin();
    return trusted(event) && origin !== null && isServerUrl(event.senderFrame?.url ?? "", origin);
  };
  /** The saved servers, for a call that changes or tests them. */
  const managed = (event: IpcMainInvokeEvent) => {
    if (!trusted(event) || !host.servers) throw new Error("Unauthorized");
    if (!local(event)) {
      throw new Error("Switch to this computer's own server to manage the saved servers.");
    }
    return host.servers;
  };

  ipcMain.handle(CHANNELS.info, (event) => (trusted(event) ? host.info() : null));

  // Folders and browser views are this computer's: another server's page has no use for them.
  ipcMain.handle(CHANNELS.pickFolder, async (event, raw) => {
    if (!local(event)) return null;
    const opts = PickFolder.parse(raw ?? {});
    const win = BrowserWindow.fromWebContents(event.sender) ?? host.window();
    const options = {
      title: opts.title ?? "Choose a folder",
      // Showing a folder on another computer would sign in there with the user's account.
      defaultPath: /^[\\/]{2}/.test(opts.defaultPath ?? "") ? undefined : opts.defaultPath,
      properties: ["openDirectory", "createDirectory"] as Array<
        "openDirectory" | "createDirectory"
      >,
    };
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options);
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  // A notification with the tag of one still on screen replaces it (a grouped burst stays one).
  const notifier = createNotifier(
    (opts) =>
      new Notification({ ...opts, icon: process.platform === "darwin" ? undefined : host.icon }),
    (tag) => {
      host.showWindow();
      if (tag) host.window()?.webContents.send(CHANNELS.notificationClick, tag);
    },
  );
  ipcMain.on(CHANNELS.notify, (event, raw) => {
    if (!trusted(event) || !Notification.isSupported()) return;
    const parsed = DesktopNotification.safeParse(raw);
    if (!parsed.success) return;
    notifier.show({
      title: parsed.data.title,
      body: parsed.data.body ?? "",
      tag: parsed.data.tag || undefined,
    });
  });

  ipcMain.on(CHANNELS.openExternal, (event, raw) => {
    if (!trusted(event) || typeof raw !== "string") return;
    const url = externalUrl(raw);
    if (url) void shell.openExternal(url);
  });

  ipcMain.on(CHANNELS.setBadge, (event, raw) => {
    if (!trusted(event)) return;
    const count = z.int().min(0).max(100_000).safeParse(raw);
    if (count.success) host.setBadge(count.data);
  });

  // Native browser views: the UI only places them; tabs and navigation go through the server.
  ipcMain.on(CHANNELS.browserShow, (event, raw) => {
    if (!local(event)) return;
    const show = NativeBrowserShow.safeParse(raw);
    if (show.success) host.browser.show(show.data.sessionId, show.data.bounds);
  });
  ipcMain.on(CHANNELS.browserHide, (event, raw) => {
    if (!local(event)) return;
    const sessionId = Id.safeParse(raw);
    if (sessionId.success) host.browser.hide(sessionId.data);
  });
  ipcMain.handle(CHANNELS.browserCapture, (event, raw) => {
    if (!local(event)) return null;
    const sessionId = Id.safeParse(raw);
    return sessionId.success ? host.browser.capture(sessionId.data) : null;
  });
  ipcMain.on(CHANNELS.browserInspect, (event, raw) => {
    if (!local(event)) return;
    const sessionId = Id.safeParse(raw);
    if (sessionId.success) host.browser.inspect(sessionId.data);
  });

  ipcMain.handle(CHANNELS.serversList, (event) => {
    if (!trusted(event) || !host.servers) return null;
    const registry = host.servers.list();
    return local(event) ? registry : redactedServers(registry);
  });
  ipcMain.handle(CHANNELS.serversAdd, (event, raw) => {
    const servers = managed(event);
    return servers.add(CreateServerConnectionRequest.parse(raw));
  });
  ipcMain.handle(CHANNELS.serversUpdate, (event, raw) => {
    const servers = managed(event);
    const payload = z.object({ id: Id, patch: UpdateServerConnectionRequest }).parse(raw);
    return servers.update(payload.id, payload.patch);
  });
  ipcMain.handle(CHANNELS.serversRemove, (event, raw) => managed(event).remove(Id.parse(raw)));
  ipcMain.handle(CHANNELS.serversTest, (event, raw) => managed(event).test(Id.parse(raw)));
  ipcMain.handle(CHANNELS.serversSwitch, async (event, raw) => {
    if (!trusted(event) || !host.servers) {
      throw new Error("Unauthorized");
    }
    const id = Id.parse(raw);
    const own = local(event);
    const result = await host.servers.switchTo(id);
    // Why it failed names hosts, ports and users of this computer's saved servers.
    return own || result.error === null
      ? result
      : { ...result, error: "Couldn't connect to that server" };
  });
}

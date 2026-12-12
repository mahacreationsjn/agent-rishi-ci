import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerBridge } from "../src/main/ipc";
import { CHANNELS } from "../src/shared/channels";

type InvokeHandler = (event: { senderFrame?: { url?: string } }, ...args: unknown[]) => unknown;
const handlers = new Map<string, InvokeHandler>();

vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: () => null },
  dialog: { showOpenDialog: vi.fn() },
  Notification: { isSupported: () => false },
  shell: { openExternal: vi.fn() },
  ipcMain: {
    handle: (channel: string, fn: InvokeHandler) => {
      handlers.set(channel, fn);
    },
    on: vi.fn(),
  },
}));

describe("Desktop IPC Security — Server Switcher Bridge", () => {
  const servers = {
    list: vi.fn(() => ({ version: 1 as const, activeConnectionId: "local", connections: [] })),
    add: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(() => ({ ok: true })),
    test: vi.fn(async () => ({ ok: true, status: "connected" as const, error: null })),
    switchTo: vi.fn(async (id: string) => ({ ok: true, activeConnectionId: id, error: null })),
  };

  beforeEach(() => {
    handlers.clear();
    vi.clearAllMocks();
    registerBridge({
      info: () => ({ version: "1.0.0", edition: "standard" }) as never,
      origin: () => "http://127.0.0.1:4317",
      window: () => null,
      showWindow: vi.fn(),
      setBadge: vi.fn(),
      icon: "",
      log: vi.fn(),
      browser: {
        show: vi.fn(),
        hide: vi.fn(),
        capture: vi.fn(async () => null),
        inspect: vi.fn(),
      },
      servers,
    });
  });

  it("rejects servers:* IPC calls from untrusted origins", async () => {
    const evilEvent = { senderFrame: { url: "https://evil.example/payload" } };

    expect(handlers.get(CHANNELS.serversList)?.(evilEvent)).toBeNull();
    expect(() =>
      handlers.get(CHANNELS.serversAdd)?.(evilEvent, {
        name: "Evil",
        kind: "http",
        url: "http://127.0.0.1:9999",
      }),
    ).toThrow(/Unauthorized/);
    expect(() => handlers.get(CHANNELS.serversRemove)?.(evilEvent, "remote-1")).toThrow(
      /Unauthorized/,
    );
    expect(() => handlers.get(CHANNELS.serversTest)?.(evilEvent, "local")).toThrow(/Unauthorized/);
    expect(() => handlers.get(CHANNELS.serversSwitch)?.(evilEvent, "local")).toThrow(
      /Unauthorized/,
    );

    expect(servers.list).not.toHaveBeenCalled();
    expect(servers.add).not.toHaveBeenCalled();
    expect(servers.remove).not.toHaveBeenCalled();
  });

  it("accepts valid servers:* IPC calls from trusted server origin and rejects malformed payloads", async () => {
    const trustedEvent = { senderFrame: { url: "http://127.0.0.1:4317/settings" } };

    expect(handlers.get(CHANNELS.serversList)?.(trustedEvent)).toEqual({
      version: 1,
      activeConnectionId: "local",
      connections: [],
    });
    expect(servers.list).toHaveBeenCalledTimes(1);

    expect(() =>
      handlers.get(CHANNELS.serversAdd)?.(trustedEvent, {
        name: "Bad HTTP",
        kind: "http",
        // missing required url
      }),
    ).toThrow();
    expect(servers.add).not.toHaveBeenCalled();

    await handlers.get(CHANNELS.serversSwitch)?.(trustedEvent, "local");
    expect(servers.switchTo).toHaveBeenCalledWith("local");
  });
});

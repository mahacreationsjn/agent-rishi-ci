import { PAGE_KEY_HEADER } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFetcher } from "@/lib/api/http";
import { httpAuthApi } from "@/lib/api/network-api";
import { RealtimeSocket } from "@/lib/api/realtime-socket";
import { openTerminalSocket } from "@/lib/api/terminal-channel";
import { pageKey, savePageKey, takePageKey } from "@/lib/page-key";

const KEY = "k".repeat(43);

describe("the page key", () => {
  beforeEach(() => savePageKey(null));
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    history.replaceState(null, "", "/");
  });

  it("is taken out of the address of a sign-in link and kept", () => {
    history.replaceState(null, "", `/sessions/s1?tab=files#agent-rishi-page=${KEY}`);
    takePageKey();
    expect(pageKey()).toBe(KEY);
    expect(location.href).toMatch(/\/sessions\/s1\?tab=files$/);
  });

  it("stays when the page is opened without one, and other fragments are left alone", () => {
    savePageKey(KEY);
    history.replaceState(null, "", "/settings#network");
    takePageKey();
    expect(pageKey()).toBe(KEY);
    expect(location.hash).toBe("#network");
  });

  it("works where the browser lets the page store nothing", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    savePageKey(KEY);
    expect(pageKey()).toBe(KEY);
  });

  it("goes with every request, and with every socket as a subprotocol", async () => {
    savePageKey(KEY);
    const sent = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}"));
    const sockets: string[][] = [];
    vi.stubGlobal("fetch", sent);
    vi.stubGlobal(
      "WebSocket",
      class {
        constructor(_url: string, protocols: string[]) {
          sockets.push(protocols);
        }
        close() {}
        send() {}
      },
    );
    await createFetcher("http://a", () => {}).post("/x", {});
    expect(sent.mock.calls[0]?.[1].headers).toMatchObject({
      [PAGE_KEY_HEADER]: KEY,
      "content-type": "application/json",
    });
    new RealtimeSocket("ws://a/ws").subscribe(0, () => {});
    openTerminalSocket("ws://a", { sessionId: "s1" });
    const protocols = ["agent-rishi", `agent-rishi.page.${KEY}`];
    expect(sockets).toEqual([protocols, protocols]);
  });

  it("comes with a password sign-in and ends with the sign-out", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ ok: true, pageKey: KEY }));
    const auth = httpAuthApi("http://a");
    await auth.signIn("a password");
    expect(pageKey()).toBe(KEY);
    await auth.signOut();
    expect(pageKey()).toBeNull();
  });
});

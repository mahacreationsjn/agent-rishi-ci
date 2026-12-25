import {
  PAGE_KEY_FRAGMENT,
  PAGE_KEY_HEADER,
  pageSocketProtocols,
  SignInResponse,
} from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import {
  auth,
  cookieOf,
  enable,
  from,
  LAN,
  local,
  PHONE,
  PORT,
  phone,
  signIn,
  TOKEN,
  useNetworkApp,
} from "./support/network-app";

/** Opens the link the way a browser does: the cookie, and the key the page finds in its URL. */
async function openLink(path = "/") {
  const res = await local(`${path}?token=${TOKEN}`, { redirect: "manual" });
  const [to, fragment] = (res.headers.get("location") ?? "").split("#");
  return { to, cookie: cookieOf(res), key: new URLSearchParams(fragment).get(PAGE_KEY_FRAGMENT) };
}
const withKey = (cookie: string, key: string | null) => ({ cookie, [PAGE_KEY_HEADER]: key ?? "" });

describe("the page key next to the cookie", () => {
  useNetworkApp();

  it("is handed to the page behind the link, and opens the API with the cookie", async () => {
    const { to, cookie, key } = await openLink("/sessions/s1");
    expect(to).toBe("/sessions/s1");
    expect(key).toMatch(/^[\w-]{43}$/);
    expect((await local("/api/snapshot", { headers: withKey(cookie, key) })).status).toBe(200);
  });

  // What an agent's dev server on another port of 127.0.0.1 gets when the user opens it.
  it("refuses the cookie alone, for the API and the sockets", async () => {
    const { cookie, key } = await openLink();
    for (const path of ["/api/snapshot", "/api/network", "/ws"]) {
      expect((await local(path, { headers: { cookie } })).status, path).toBe(401);
      expect((await local(path, { headers: withKey(cookie, "x") })).status, path).toBe(401);
      const alone = { [PAGE_KEY_HEADER]: key ?? "" };
      expect((await local(path, { headers: alone })).status, path).toBe(401);
    }
  });

  it("belongs to one browser session", async () => {
    const [one, two] = [await openLink(), await openLink()];
    expect(one.key).not.toBe(two.key);
    const crossed = await local("/api/snapshot", { headers: withKey(one.cookie, two.key) });
    expect(crossed.status).toBe(401);
  });

  it("is given again, for the same session, to a browser that opens the link again", async () => {
    const { cookie, key } = await openLink();
    const again = await local(`/?token=${TOKEN}`, { headers: { cookie } });
    expect(again.headers.get("set-cookie")).toBeNull();
    expect(again.headers.get("location")).toContain(key ?? "none");
  });

  it("reaches a socket as a subprotocol", async () => {
    const { cookie, key } = await openLink();
    const headers = { cookie, "sec-websocket-protocol": pageSocketProtocols(key).join(", ") };
    expect((await local("/ws", { headers })).status).toBe(200);
  });

  it("isn't needed to show the page or load a stored artifact into it", async () => {
    const { cookie } = await openLink();
    expect((await local("/", { headers: { cookie } })).status).toBe(200);
    expect((await local("/api/artifacts/a1", { headers: { cookie } })).status).not.toBe(401);
    const change = { method: "DELETE", headers: { cookie } };
    expect((await local("/api/artifacts/a1", change)).status).toBe(401);
    expect((await local("/api/artifacts/a1/meta", { headers: { cookie } })).status).toBe(401);
  });

  it("isn't needed with the install token itself", async () => {
    expect((await local("/api/snapshot", { headers: auth })).status).toBe(200);
  });

  it("comes with a remote sign-in, whose cookie alone opens nothing either", async () => {
    await enable();
    const res = await signIn();
    const cookie = cookieOf(res);
    const { pageKey } = SignInResponse.parse(await res.json());
    expect((await phone("/api/snapshot", { headers: { cookie } })).status).toBe(401);
    expect((await phone("/ws", { headers: { cookie } })).status).toBe(401);
    const headers = withKey(cookie, pageKey);
    expect((await phone("/api/snapshot", { headers })).status).toBe(200);
    // The computer's own agent, on its own LAN address, without an Origin.
    const replay = await from(LAN, "/api/snapshot", {
      host: `${LAN}:${PORT}`,
      headers: { cookie },
    });
    expect(replay.status).toBe(401);
    expect(PHONE).not.toBe(LAN);
  });

  it("decides whether the page counts as signed in", async () => {
    const { cookie, key } = await openLink();
    const signedIn = async (headers: Record<string, string>) =>
      ((await (await local("/api/auth/status", { headers })).json()) as { signedIn: boolean })
        .signedIn;
    expect(await signedIn({ cookie })).toBe(false);
    expect(await signedIn(withKey(cookie, key))).toBe(true);
  });
});

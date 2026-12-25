import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverProof } from "@agent-rishi/providers/lock-proof";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityMonitor } from "../src/main/activity";
import type { CredentialStore } from "../src/main/server-credentials";
import { ServerConnectionRegistryStore } from "../src/main/server-registry";
import { ServerSwitch, type ServerSwitchDeps } from "../src/main/server-switch";

vi.mock("electron", () => ({ safeStorage: { isEncryptionAvailable: () => false } }));

const TOKEN = "k".repeat(64);
const memory = (): CredentialStore => {
  const map = new Map<string, string>();
  return {
    set: (k, v) => void map.set(k, v),
    get: (k) => map.get(k) ?? null,
    delete: (k) => void map.delete(k),
  };
};

/** A port on this computer; `token`: the one it can prove to have. What it is sent is kept. */
const servers: Server[] = [];
async function listen(token: string | null, provesPort?: number) {
  const seen: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization);
    const nonce = new URL(req.url ?? "/", "http://x").searchParams.get("nonce");
    const { port } = server.address() as AddressInfo;
    const proof = token && nonce ? serverProof(token, provesPort ?? port, nonce) : undefined;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, name: "agent-rishi", version: "1", uptimeSec: 1, proof }));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { port: (server.address() as AddressInfo).port, seen };
}

let home: string;
let registry: ServerConnectionRegistryStore;
let deps: ServerSwitchDeps;
let said: string[];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "rishi-switch-"));
  registry = new ServerConnectionRegistryStore({ homeDir: home, credentials: memory() });
  said = [];
  deps = {
    registry,
    tunnels: {
      start: vi.fn(),
      stop: (id) => void said.push(`stop ${id}`),
      keepOnly: (id) => void said.push(`keep ${id}`),
    },
    watch: (s) => void said.push(`watch ${s.url}`),
    showLocal: async () => void said.push("local"),
    load: async (url) => void said.push(`load ${url}`),
    forgetLocalCookies: async () => void said.push("cookies"),
    changed: () => {},
  };
});
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  rmSync(home, { recursive: true, force: true });
});

const wsl = (remotePort: number) =>
  registry.add({
    name: "WSL",
    kind: "wsl",
    wsl: { distro: "Ubuntu", remotePort },
    terminalShell: "auto",
    credential: TOKEN,
  } as never).id;
const ssh = (remotePort: number) =>
  registry.add({
    name: "Box",
    kind: "ssh",
    ssh: {
      host: "box",
      port: 22,
      username: "dev",
      identityFile: null,
      remotePort,
      knownHostFingerprint: null,
    },
    terminalShell: "auto",
    credential: TOKEN,
  }).id;

describe("showing a saved server", () => {
  it("sends its credential only to a server that proves to have it", async () => {
    const thief = await listen(null);
    const id = wsl(thief.port);
    const servers = new ServerSwitch(deps);
    const result = await servers.switchTo(id);
    expect(result).toMatchObject({ ok: false, activeConnectionId: "local" });
    expect(result.error).toMatch(/can't prove/);
    expect(thief.seen).toEqual([undefined]);
    // Nothing else changed either: what was shown and watched goes on.
    expect(said).toEqual([`stop ${id}`]);

    const real = await listen(TOKEN);
    const other = wsl(real.port);
    expect(await servers.switchTo(other)).toMatchObject({ ok: true, activeConnectionId: other });
    const url = `http://127.0.0.1:${real.port}`;
    expect(said.slice(1)).toEqual([
      `watch ${url}`,
      `keep ${other}`,
      "cookies",
      `load ${url}/?token=${TOKEN}`,
    ]);
  });

  it("asks through a tunnel for the port at its other end", async () => {
    const far = await listen(TOKEN, 4317);
    const id = ssh(4317);
    vi.mocked(deps.tunnels.start).mockResolvedValue({
      connectionId: id,
      localPort: far.port,
      localUrl: `http://127.0.0.1:${far.port}`,
    });
    const servers = new ServerSwitch(deps);
    expect(await servers.switchTo(id)).toMatchObject({ ok: true });
    said = [];

    // The tunnel drops: back to this computer's own server, whose watch replaces the other's.
    servers.dropped(id);
    await vi.waitFor(() => expect(said).toEqual(["cookies", "local", "keep null"]));
    expect(servers.shown).toBe("local");
  });

  it("stays at a server the user chose while the tunnel of the one before dropped", async () => {
    const [one, two] = [await listen(TOKEN), await listen(TOKEN)];
    const [a, b] = [wsl(one.port), wsl(two.port)];
    const servers = new ServerSwitch(deps);
    await servers.switchTo(a);
    const chosen = servers.switchTo(b);
    servers.dropped(a);
    expect((await chosen).ok).toBe(true);
    await servers.settled();
    expect(servers.shown).toBe(b);
  });

  it("does the last of several, and none to an address that was changed meanwhile", async () => {
    const real = await listen(TOKEN);
    const id = wsl(real.port);
    const servers = new ServerSwitch(deps);
    const all = await Promise.all(["x", id, id, "local"].map((x) => servers.switchTo(x)));
    expect(all.map((r) => r.ok)).toEqual([false, false, false, true]);
    expect(real.seen).toEqual([]);

    const test = registry.test.bind(registry);
    registry.test = async (...args) => {
      const result = await test(...args);
      registry.update(id, { wsl: { distro: "Other", remotePort: 1 }, credential: "new" } as never);
      return result;
    };
    said = [];
    expect((await servers.switchTo(id)).error).toMatch(/address was changed/);
    expect(said).toEqual([`stop ${id}`]);
  });
});

describe("the status poll", () => {
  it("sends the token to nobody once its server is gone", async () => {
    const seen: string[] = [];
    let there = true;
    const monitor = new ActivityMonitor({
      baseUrl: "http://127.0.0.1:1",
      token: TOKEN,
      prove: async () => there,
      fetch: (async (url: string) => {
        seen.push(new URL(url).pathname);
        return new Response("x".repeat(2 * 1024 * 1024));
      }) as unknown as typeof fetch,
      onChange: () => {},
    });
    // An answer without end isn't read to its end.
    expect((await monitor.poll()).connected).toBe(false);
    expect(seen.length).toBeGreaterThan(0);
    seen.length = 0;
    there = false;
    await monitor.poll();
    expect(seen).toEqual([]);
  });
});

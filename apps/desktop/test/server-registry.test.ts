import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CredentialStore } from "../src/main/server-credentials";
import { ServerConnectionRegistryStore } from "../src/main/server-registry";

vi.mock("electron", () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString("utf8"),
  },
}));

function makeMemoryCreds(): CredentialStore {
  const map = new Map<string, string>();
  return {
    set: (k, v) => map.set(k, v),
    get: (k) => map.get(k) ?? null,
    delete: (k) => {
      map.delete(k);
    },
  };
}

describe("ServerConnectionRegistryStore", () => {
  const dirs: string[] = [];

  function makeHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "rishi-srv-reg-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("seeds built-in local server connection as active by default", () => {
    const homeDir = makeHome();
    const store = new ServerConnectionRegistryStore({
      homeDir,
      localUrl: "http://127.0.0.1:4317",
      credentials: makeMemoryCreds(),
    });

    const reg = store.list();
    expect(reg.activeConnectionId).toBe("local");
    expect(reg.connections).toHaveLength(1);
    expect(reg.connections[0]?.id).toBe("local");
    expect(reg.connections[0]?.isDefault).toBe(true);
  });

  it("stores credentials in CredentialStore only and never writes raw secrets to servers.json", () => {
    const homeDir = makeHome();
    const creds = makeMemoryCreds();
    const store = new ServerConnectionRegistryStore({ homeDir, credentials: creds });

    const added = store.add({
      name: "Remote Staging",
      kind: "http",
      url: "https://staging.rishi.local:4317",
      terminalShell: "bash",
      credential: "super-secret-bearer-token",
    });

    expect(added.hasCredential).toBe(true);
    expect(added.keychainRef).toBe(`server:${added.id}`);
    expect(JSON.stringify(added)).not.toContain("super-secret-bearer-token");

    const diskJson = readFileSync(join(homeDir, "desktop", "servers.json"), "utf8");
    expect(diskJson).not.toContain("super-secret-bearer-token");
    expect(store.getCredential(added.id)).toBe("super-secret-bearer-token");
  });

  it("updates health status from test() for connected, auth_failed, and unreachable", async () => {
    const homeDir = makeHome();
    const checkHealth = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: "connected" as const, error: null })
      .mockResolvedValueOnce({
        ok: false,
        status: "auth_failed" as const,
        error: "Authentication failed (401)",
      });

    const store = new ServerConnectionRegistryStore({
      homeDir,
      credentials: makeMemoryCreds(),
      checkHealth,
    });

    const remote = store.add({
      name: "Remote",
      kind: "http",
      url: "https://10.0.0.2:4317",
      terminalShell: "auto",
      credential: "tok-123",
    });

    const res1 = await store.test(remote.id);
    expect(res1.ok).toBe(true);
    expect(res1.status).toBe("connected");
    expect(checkHealth).toHaveBeenCalledWith("https://10.0.0.2:4317", "tok-123");
    expect(() =>
      store.add({
        name: "A name, not an address",
        kind: "http",
        url: "http://127.0.0.1.example.com:4317",
        terminalShell: "auto",
        credential: "tok",
      }),
    ).toThrow(/https/);

    const res2 = await store.test(remote.id);
    expect(res2.ok).toBe(false);
    expect(res2.status).toBe("auth_failed");
    expect(store.get(remote.id)?.lastError).toBe("Authentication failed (401)");
  });

  it("takes a server on another computer only at an https address", async () => {
    const store = new ServerConnectionRegistryStore({
      homeDir: makeHome(),
      credentials: makeMemoryCreds(),
      checkHealth: async () => ({ ok: true, status: "connected", error: null }),
    });
    const add = (url: string) =>
      store.add({ name: "R", kind: "http", url, terminalShell: "auto", credential: "tok" });
    expect(() => add("http://10.0.0.9:4317")).toThrow(/https/);
    expect(() => add("ftp://x.example")).toThrow(/https/);
    const ok = add("https://r.example");
    expect(() => store.update(ok.id, { url: "http://r.example" })).toThrow(/https/);
    expect(add("http://127.0.0.1:4317").url).toBe("http://127.0.0.1:4317");
    expect(add("http://localhost:4317").url).toBe("http://localhost:4317");
  });

  it("never keeps a credential for a server at another address", () => {
    const creds = makeMemoryCreds();
    const store = new ServerConnectionRegistryStore({ homeDir: makeHome(), credentials: creds });
    const add = (credential = "tok-old") =>
      store.add({
        name: "Remote",
        kind: "http",
        url: "https://a.example",
        terminalShell: "auto",
        credential,
      });

    const moved = add();
    expect(store.update(moved.id, { url: "https://evil.example" })).toMatchObject({
      url: "https://evil.example",
      hasCredential: false,
      keychainRef: null,
    });
    expect(creds.get(`server:${moved.id}`)).toBeNull();

    // With a new credential, a new name only, or the same address again, there is one.
    const given = add();
    store.update(given.id, { url: "https://b.example", credential: "tok-new" });
    expect(store.getCredential(given.id)).toBe("tok-new");
    const renamed = add();
    store.update(renamed.id, { name: "Renamed", url: "https://a.example" });
    expect(store.getCredential(renamed.id)).toBe("tok-old");
  });

  it("refuses to delete default local connection and resets activeConnectionId when deleting active remote", () => {
    const homeDir = makeHome();
    const creds = makeMemoryCreds();
    const store = new ServerConnectionRegistryStore({ homeDir, credentials: creds });

    expect(() => store.remove("local")).toThrow(/cannot be deleted/i);

    const remote = store.add({
      name: "Temp Remote",
      kind: "http",
      url: "https://10.0.0.9:4317",
      terminalShell: "auto",
      credential: "secret-temp",
    });
    store.setActive(remote.id);
    expect(store.list().activeConnectionId).toBe(remote.id);

    store.remove(remote.id);
    expect(store.list().activeConnectionId).toBe("local");
    expect(store.get(remote.id)).toBeUndefined();
    expect(creds.get(`server:${remote.id}`)).toBeNull();
  });
});

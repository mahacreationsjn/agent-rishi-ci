import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { ensureLocalOwner } from "../src/services/owner";
import { createSecretStore, type SecretStore } from "../src/services/secrets";
import { VaultService } from "../src/services/vault/vault-service";

/**
 * On Linux the keychain library falls back, without a word, to the kernel's keyring when there is
 * no Secret Service, and that is empty after a restart of the computer. The Vault's key must never
 * be made there.
 */

let dir: string;
let database: Database;
/** What each of Linux's two stores holds, and whether there is a Secret Service. */
let service: Map<string, string>;
let kernel: Map<string, string>;
let hasService: boolean;

/** The library's `AsyncEntry`, with its two Linux stores and its silent fallback. */
class Entry {
  private readonly store: Map<string, string>;
  constructor(
    _service: string,
    private readonly name: string,
    options?: { linux?: { store?: "secret-service" | "keyutils" } } | null,
  ) {
    const wanted = options?.linux?.store;
    if (wanted === "secret-service" && !hasService) throw new Error("no Secret Service");
    this.store = wanted === "keyutils" || !hasService ? kernel : service;
  }
  async getPassword() {
    return this.store.get(this.name) ?? null;
  }
  async setPassword(value: string) {
    this.store.set(this.name, value);
  }
  async deletePassword() {
    return this.store.delete(this.name);
  }
}

const linuxStore = () => createSecretStore(undefined, "linux", async () => ({ AsyncEntry: Entry }));

async function vault(keys: SecretStore) {
  const made = new VaultService({ db: database.db, keys, owner: ensureLocalOwner(database.db) });
  return { made, status: await made.open() };
}
const secret = {
  kind: "env-secret",
  name: "A",
  envName: "A_TOKEN",
  value: "value-0123456",
} as const;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-key-store-"));
  database = openDatabase(join(dir, "agent-rishi.db"));
  service = new Map();
  kernel = new Map();
  hasService = true;
});
afterEach(() => {
  database.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("the Vault's key on Linux", () => {
  it("is kept by the Secret Service, and the Vault opens again after a restart", async () => {
    const first = await vault(await linuxStore());
    expect(first.status.state).toBe("ready");
    first.made.create(secret);
    expect([...service.keys()]).toEqual(["vault.dataKey"]);
    expect(kernel.size).toBe(0);
    expect((await vault(await linuxStore())).made.list()[0]?.readable).toBe(true);
  });

  it("is never made in the kernel's keyring: without a Secret Service there is no Vault", async () => {
    hasService = false;
    const { made, status } = await vault(await linuxStore());
    expect(status).toMatchObject({ state: "unavailable" });
    expect(status.reason).toMatch(/Secret Service/);
    expect(kernel.size).toBe(0);
    expect(() => made.create(secret)).toThrow(/keychain/);
  });

  /** As versions before this one left it: items, and their key in the kernel's keyring only. */
  async function keyInKernelOnly() {
    (await vault(await linuxStore())).made.create(secret);
    kernel = new Map(service);
    service = new Map();
    hasService = false;
  }

  it("warns while an older version's key is only in the kernel, and takes no new values", async () => {
    await keyInKernelOnly();
    const { made, status } = await vault(await linuxStore());
    expect(status.state).toBe("ready");
    expect(status.reason).toMatch(/lost when this computer restarts/);
    const [item] = made.list();
    expect(item?.readable).toBe(true);
    const refused = expect.objectContaining({ code: "vault_key_not_kept" });
    expect(() => made.create(secret)).toThrow(refused);
    expect(() => made.importEnv("B_TOKEN=value-0123456")).toThrow(refused);
    expect(() => made.update(item?.id as string, { value: "value-987654" })).toThrow(refused);
    expect(made.update(item?.id as string, { name: "Renamed" }).name).toBe("Renamed");
  });

  it("moves such a key to the Secret Service once there is one", async () => {
    await keyInKernelOnly();
    const key = kernel.get("vault.dataKey");
    hasService = true;
    const { made, status } = await vault(await linuxStore());
    expect(status).toMatchObject({ state: "ready", reason: null });
    expect(made.list()[0]?.readable).toBe(true);
    expect(service.get("vault.dataKey")).toBe(key);
    expect(kernel.has("vault.dataKey")).toBe(false);
  });
});

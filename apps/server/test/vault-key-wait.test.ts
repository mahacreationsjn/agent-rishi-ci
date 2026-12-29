import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { ensureLocalOwner } from "../src/services/owner";
import { MemorySecretStore } from "../src/services/secrets";
import { VaultService } from "../src/services/vault/vault-service";

/** A locked keychain asks the user first, and answers only then: the server can't wait for that. */

let dir: string;
let database: Database;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-key-wait-"));
  database = openDatabase(join(dir, "agent-rishi.db"));
});
afterEach(() => {
  database.close();
  rmSync(dir, { recursive: true, force: true });
});

const service = (keys: MemorySecretStore) =>
  new VaultService({
    db: database.db,
    keys,
    owner: ensureLocalOwner(database.db),
    allowMemoryKey: true,
    waitMs: 30,
  });
const secret = {
  kind: "env-secret",
  name: "A",
  envName: "A_TOKEN",
  value: "value-0123456",
} as const;

it.each([true, false])(
  "starts without a keychain that doesn't answer, and opens once it does (items: %s)",
  async (withItem) => {
    const keys = new MemorySecretStore();
    const before = service(keys);
    await before.open();
    if (withItem) before.create(secret);

    const get = keys.get.bind(keys);
    let unlock = () => {};
    const unlocked = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    keys.get = async (key) => unlocked.then(() => get(key));
    const vault = service(keys);
    const status = await vault.open();
    expect(status.state).toBe(withItem ? "locked" : "unavailable");
    expect(status.reason).toMatch(/Is it locked\?/);
    expect(() => vault.create(secret)).toThrow(/locked/);

    unlock();
    await expect.poll(() => vault.status().state).toBe("ready");
    expect(vault.list().map((i) => i.readable)).toEqual(withItem ? [true] : []);
    expect(vault.create(secret).readable).toBe(true);
  },
);

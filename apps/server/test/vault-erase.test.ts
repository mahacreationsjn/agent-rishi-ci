import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { vaultItems } from "../src/db/schema";
import { ensureLocalOwner } from "../src/services/owner";
import { MemorySecretStore } from "../src/services/secrets";
import { VaultService } from "../src/services/vault/vault-service";

let dir: string;
let database: Database;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-vault-erase-"));
  database = openDatabase(join(dir, "agent-rishi.db"));
});
afterEach(() => {
  database.close();
  rmSync(dir, { recursive: true, force: true });
});

const filesWith = (text: string) =>
  readdirSync(dir).filter((f) => readFileSync(join(dir, f)).includes(text));

it("leaves no ciphertext of a replaced or deleted value in the database's files", async () => {
  const vault = new VaultService({
    db: database.db,
    keys: new MemorySecretStore(),
    owner: ensureLocalOwner(database.db),
    allowMemoryKey: true,
  });
  await vault.open();
  const sealed = () => database.db.select().from(vaultItems).get()?.sealed as string;
  const { id } = vault.create({
    kind: "env-secret",
    name: "A",
    envName: "A_TOKEN",
    value: "first-value-0123",
  });
  const first = sealed();
  expect(filesWith(first)).not.toEqual([]);
  // A longer value, so SQLite can't simply write over the old one.
  vault.update(id, { value: "second-value-".repeat(20) });
  const second = sealed();
  expect(filesWith(first)).toEqual([]);
  await vault.delete(id);
  expect(filesWith(second)).toEqual([]);
});

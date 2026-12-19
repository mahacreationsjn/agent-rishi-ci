import { chmodSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/node-sqlite";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import * as schema from "./schema";

export type Db = ReturnType<typeof createDrizzle>;

function createDrizzle(client: DatabaseSync) {
  return drizzle({ client });
}

/** Locate the drizzle migrations folder in dev (`apps/server/drizzle`) or a bundle (`dist/drizzle`). */
export function findMigrationsDir(explicit?: string): string {
  const here = import.meta.dirname;
  const candidates = [
    explicit,
    resolve(here, "../../drizzle"),
    resolve(here, "drizzle"),
    resolve(here, "../drizzle"),
  ].filter((c): c is string => Boolean(c));
  const found = candidates.find((c) => existsSync(c));
  if (!found) throw new Error(`Drizzle migrations not found (looked in ${candidates.join(", ")})`);
  return found;
}

export interface Database {
  db: Db;
  client: DatabaseSync;
  close(): void;
}

/**
 * Open (or create) the SQLite database in WAL mode and apply pending migrations. Transcript
 * items the search index hasn't seen are indexed later, in the background (`SearchBackfill`).
 */
export function openDatabase(file: string, migrationsDir?: string): Database {
  const client = new DatabaseSync(file);
  client.exec("PRAGMA journal_mode = WAL;");
  ownerOnly(file, `${file}-wal`, `${file}-shm`);
  client.exec("PRAGMA synchronous = NORMAL;");
  client.exec("PRAGMA foreign_keys = ON;");
  client.exec("PRAGMA busy_timeout = 5000;");
  const db = createDrizzle(client);
  migrate(db, { migrationsFolder: findMigrationsDir(migrationsDir) });
  return {
    db,
    client,
    close: () => {
      if (client.isOpen) client.close();
    },
  };
}

/** Makes existing files readable and writable by this user only (not on Windows). */
export function ownerOnly(...files: string[]): void {
  if (process.platform === "win32") return;
  for (const f of files) if (existsSync(f)) chmodSync(f, 0o600);
}

export { schema };

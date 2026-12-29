import { sql } from "drizzle-orm";
import type { Db } from "../../db/client";

/**
 * Run `work`, which replaces or deletes sealed values, so their old ciphertext doesn't stay in the
 * database's files: SQLite otherwise only marks the space as free, and keeps what was there in the
 * write-ahead log too. Emptying the log waits for nobody; when a reader holds it, a later
 * checkpoint writes over it. Copies in backups are out of reach here.
 */
export function erasing<T>(db: Db, work: () => T): T {
  db.run(sql`PRAGMA secure_delete = ON`);
  try {
    return work();
  } finally {
    db.run(sql`PRAGMA secure_delete = OFF`);
    db.run(sql`PRAGMA wal_checkpoint(TRUNCATE)`);
  }
}

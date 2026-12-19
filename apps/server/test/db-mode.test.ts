import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/client";
import { backupDatabase } from "../src/db/safety";

/** The database holds sessions, transcripts and tokens: only this user may read it or its backups. */
describe.skipIf(process.platform === "win32")("the database files", () => {
  it("are only this user's, with their backups", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-rishi-db-"));
    const file = join(dir, "agent-rishi.db");
    const db = openDatabase(file);
    for (const f of [file, `${file}-wal`, `${file}-shm`]) {
      expect(statSync(f).mode & 0o777, f).toBe(0o600);
    }
    const backups = join(dir, "backups");
    const made = await backupDatabase(db.client, backups, "1.0.0");
    db.close();
    expect(statSync(backups).mode & 0o777).toBe(0o700);
    expect(statSync(made.file).mode & 0o777).toBe(0o600);
  });
});

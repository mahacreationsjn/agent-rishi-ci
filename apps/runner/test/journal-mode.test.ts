import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Journal } from "../src/journal";

/** Session events can hold what agents read and wrote, so only this user may read them. */
describe.skipIf(process.platform === "win32")("the runner's journal", () => {
  it("is only this user's, also after it is compacted", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "agent-rishi-journal-")), "j");
    const journal = new Journal(dir, { compactEntries: 2, persistMs: 0 });
    for (let i = 0; i < 3; i++) journal.append({ type: "runner.ready" } as never);
    journal.ack(3);
    journal.close();
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    for (const file of ["journal.jsonl", "state.json"]) {
      expect(statSync(join(dir, file)).mode & 0o777, file).toBe(0o600);
    }
  });
});

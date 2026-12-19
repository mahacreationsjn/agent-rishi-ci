import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ensureHome } from "../src/paths";

describe.skipIf(process.platform === "win32")("the data folder", () => {
  it("is only this user's, also when it was there before", () => {
    const parent = mkdtempSync(join(tmpdir(), "agent-rishi-home-"));
    const fresh = join(parent, "fresh");
    ensureHome(fresh);
    expect(statSync(fresh).mode & 0o777).toBe(0o700);
    const old = join(parent, "old");
    ensureHome(join(old, "x"));
    ensureHome(old);
    expect(statSync(old).mode & 0o777).toBe(0o700);
  });
});

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const MODULE = pathToFileURL(join(import.meta.dirname, "test-temp.mjs")).href;
const base = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-rishi-tmp-")));
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("the temp folder of a test run", () => {
  it("holds what the tests leave behind, and goes when the run ends", () => {
    const script = `
      const { useRunTempFolder } = await import(${JSON.stringify(MODULE)});
      const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const run = useRunTempFolder();
      const left = mkdtempSync(join(tmpdir(), "left-"));
      mkdirSync(join(left, "deep"));
      writeFileSync(join(left, "deep", "file"), "x");
      console.log(JSON.stringify({ run, left }));
      process.exit(3);
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { ...process.env, TEMP: base, TMP: base, TMPDIR: base },
    });
    expect(child.status, child.stderr).toBe(3);
    const { run, left } = JSON.parse(child.stdout);
    expect(dirname(run)).toBe(base);
    expect(dirname(left)).toBe(run);
    expect(existsSync(run)).toBe(false);
  });
});

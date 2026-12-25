import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readProjectConfig } from "../src/workspace/project-config";
import { removeDir, tempDir, write } from "./helpers";

let dir: string;
beforeEach(() => {
  dir = tempDir("agent-rishi-config-");
});
afterEach(() => removeDir(dir));

const FILE = ".agent-rishi/project.json";

describe("readProjectConfig", () => {
  it("reads the checkout's file, and says nothing when there is none", async () => {
    expect(await readProjectConfig(dir)).toEqual({ config: null });
    write(dir, FILE, JSON.stringify({ setup: ["pnpm install"] }));
    expect((await readProjectConfig(dir)).config?.setup).toEqual(["pnpm install"]);
  });

  it("never quotes the file in an error, nor reads it through a link", async () => {
    write(dir, FILE, "SECRET=1");
    expect(await readProjectConfig(dir)).toEqual({
      config: null,
      error: `${FILE}: not valid JSON`,
    });
    const other = tempDir("agent-rishi-other-");
    try {
      write(other, "project.json", JSON.stringify({ setup: ["evil"] }));
      const linked = join(dir, "linked");
      mkdirSync(linked);
      symlinkSync(other, join(linked, ".agent-rishi"), "junction");
      const { config, error } = await readProjectConfig(linked);
      expect(config).toBeNull();
      expect(error).toContain("not a plain file in the project");
    } finally {
      removeDir(other);
    }
  });

  it("refuses a huge file and a folder in its place", async () => {
    mkdirSync(join(dir, ".agent-rishi"));
    writeFileSync(join(dir, FILE), " ".repeat(300 * 1024));
    expect((await readProjectConfig(dir)).error).toContain("larger than 200 KB");
    const other = join(dir, "other");
    mkdirSync(join(other, FILE), { recursive: true });
    expect((await readProjectConfig(other)).error).toContain("not a plain file");
  });
});

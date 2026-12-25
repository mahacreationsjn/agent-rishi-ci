import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readReferenceImages } from "../src/image/request";
import { classifyCommand } from "../src/policy/risk";
import { DiskWorkspace } from "../src/util/disk-workspace";
import { formFields, isOversizedForm } from "../src/util/elicitation-form";
import { currentGitBranch, gitTopLevel, upstreamBranch } from "../src/util/git-head";
import { shorten, tailOf } from "../src/util/text";
import { windowsPowerShell, windowsTool } from "../src/util/windows-tool";
import { fakePng } from "./image/helpers";

const win = process.platform === "win32";
let dir: string;
let work: string;
let outside: string;
let ws: DiskWorkspace;
beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-rishi-shared-guards-")));
  work = join(dir, "work");
  outside = join(dir, "outside");
  mkdirSync(join(work, "sub"), { recursive: true });
  mkdirSync(outside);
  ws = new DiskWorkspace(work, join(dir, "home"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

describe("writing into a workspace an agent works in", () => {
  it("writes a file, in new folders too, and leaves nothing else", () => {
    ws.write("sub/a.txt", Buffer.from("one"));
    ws.write("sub/a.txt", Buffer.from("two"));
    ws.write("x/y/b.txt", Buffer.from("three"), true);
    expect(readFileSync(join(work, "sub", "a.txt"), "utf8")).toBe("two");
    expect(readdirSync(join(work, "sub"))).toEqual(["a.txt"]);
    expect(readFileSync(join(work, "x", "y", "b.txt"), "utf8")).toBe("three");
    expect(() => ws.write("no/b.txt", Buffer.from("x"))).toThrow(/folder doesn't exist/);
  });

  it("never lands outside when the folder is swapped for a link meanwhile", () => {
    const file = ws.create("sub/a.txt");
    writeSync(file.fd, "secret plan");
    let swapped = true;
    try {
      renameSync(join(work, "sub"), join(work, "old"));
      symlinkSync(outside, join(work, "sub"), "junction");
    } catch {
      swapped = false; // Windows: the open file holds its folder.
    }
    expect(swapped).toBe(!win);
    if (swapped) expect(() => file.commit()).toThrow();
    else file.commit();
    expect(readdirSync(outside)).toEqual([]);
    expect(readdirSync(join(work, swapped ? "old" : "sub"))).toEqual(swapped ? [] : ["a.txt"]);
  });

  it("keeps what is there when asked not to replace it", () => {
    writeFileSync(join(work, "a.txt"), "first");
    const file = ws.create("a.txt");
    expect(() => file.commit({ replace: false })).toThrow(/EEXIST/);
    expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("first");
    expect(readdirSync(work).sort()).toEqual(["a.txt", "sub"]);
  });

  it("refuses an agent's permissions and .git by any name that leads there", () => {
    mkdirSync(join(work, ".gemini"));
    mkdirSync(join(work, ".git"));
    symlinkSync(join(work, ".gemini"), join(work, "gem"), "junction");
    symlinkSync(join(work, ".git"), join(work, "store"), "junction");
    for (const path of [".gemini/settings.json", "gem/settings.json", ".git/x", "store/x"]) {
      expect(() => ws.write(path, Buffer.from("{}")), path).toThrow(/never/);
    }
  });

  it.skipIf(win)("refuses a permission file that is a link to another file", () => {
    mkdirSync(join(work, ".gemini"));
    mkdirSync(join(work, "config"));
    writeFileSync(join(work, "config", "gemini.json"), "{}");
    symlinkSync("../config/gemini.json", join(work, ".gemini", "settings.json"));
    symlinkSync(join(work, ".gemini"), join(work, "gem"));
    for (const path of [".gemini/settings.json", "gem/settings.json"]) {
      expect(() => ws.write(path, Buffer.from("{}")), path).toThrow(/permissions/);
    }
  });

  it.skipIf(win)("lists a link by its own size, never by what it leads to", () => {
    writeFileSync(join(outside, "big"), "x".repeat(5_000));
    symlinkSync(join(outside, "big"), join(work, "link"));
    const link = ws.list().entries.find((e) => e.path === "link");
    expect(link?.sizeBytes).toBeLessThan(5_000);
  });
});

describe("reading what an agent may have replaced", () => {
  it.skipIf(win)("never waits for a pipe named like a git file", () => {
    const pipe = (path: string) => execFileSync("mkfifo", [path]);
    pipe(join(work, "sub", ".git"));
    expect(gitTopLevel(join(work, "sub"))).toBeUndefined();
    expect(currentGitBranch(join(work, "sub"))).toBeUndefined();
    mkdirSync(join(work, "repo", ".git"), { recursive: true });
    for (const name of ["HEAD", "config", "commondir"]) pipe(join(work, "repo", ".git", name));
    expect(currentGitBranch(join(work, "repo"))).toBeUndefined();
    expect(upstreamBranch(join(work, "repo"), "main")).toBeUndefined();
    pipe(join(work, "fix.patch"));
    expect(classifyCommand("git apply fix.patch", { cwd: work }).risky).toBe(true);
  });

  it("takes no reference image through a link put in its place", async () => {
    writeFileSync(join(outside, "cat.png"), fakePng(4, 4));
    writeFileSync(join(work, "sub", "cat.png"), fakePng(2, 2));
    const path = join(work, "sub", "cat.png");
    expect(await readReferenceImages("openai", [path])).toHaveLength(1);
    renameSync(join(work, "sub"), join(work, "old"));
    symlinkSync(outside, join(work, "sub"), "junction");
    expect(existsSync(path)).toBe(true);
    await expect(readReferenceImages("openai", [path])).rejects.toMatchObject({ code: "io" });
  });
});

describe("forms of MCP servers", () => {
  const form = (count: number) =>
    ({
      type: "object",
      properties: { pick: { type: "string", enum: Array.from({ length: count }, () => "same") } },
    }) as never;

  it("name thousands of equal choices apart without counting up for each", () => {
    const started = performance.now();
    const labels = formFields(form(50_000))[0]?.choices.map((c) => c.label) ?? [];
    expect(new Set(labels).size).toBe(50_000);
    expect(labels.slice(0, 3)).toEqual(["same", "same (same)", "same (same) 2"]);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("have a limit on what they may ask", () => {
    expect(isOversizedForm(form(300))).toBe(false);
    expect(isOversizedForm(form(3_000))).toBe(true);
    const fields = Array.from({ length: 101 }, (_, i) => [`f${i}`, { type: "string" }]);
    const many = { type: "object", properties: Object.fromEntries(fields) };
    expect(isOversizedForm(many as never)).toBe(true);
  });
});

it("marks every cut, so a secret cut there is recognised", () => {
  expect(shorten("one\ntwo")).toBe("one…");
  expect(shorten("  one  ")).toBe("one");
  expect(shorten("abcdef", 4)).toBe("abc…");
  expect(tailOf("abcdef", 4)).toBe("…def");
  expect(tailOf("abcd", 4)).toBe("abcd");
});

it("names Windows's own programs by their full path", () => {
  expect(windowsTool("taskkill.exe")).toMatch(/^[A-Z]:\\.*\\System32\\taskkill\.exe$/i);
  if (win)
    for (const tool of [windowsTool("taskkill.exe"), windowsPowerShell()]) {
      expect(existsSync(tool)).toBe(true);
    }
});

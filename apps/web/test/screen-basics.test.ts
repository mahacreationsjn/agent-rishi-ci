import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** Small things every screen needs, which no single component's test would notice. */
const SRC = join(import.meta.dirname, "../src");
const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith(".tsx") || f.endsWith(".ts"))
  .map((file) => ({ file, text: readFileSync(join(SRC, file), "utf8") }));
const source = (file: string) => sources.find((s) => s.file === file)?.text ?? "";

describe("screen basics", () => {
  it("draws code only in the themes checked for contrast", () => {
    const own = sources.filter(
      (s) =>
        s.file !== join("lib", "code-themes.ts") && /"(pierre|github)-(light|dark)/.test(s.text),
    );
    expect(own.map((s) => s.file)).toEqual([]);
    // The diff package's own light theme has strings and names at 2.4:1 on an added line.
    expect(source(join("lib", "code-themes.ts"))).toContain("github-light-high-contrast");
  });

  it("shows which button has the keyboard's focus", () => {
    const bare = sources.flatMap(({ file, text }) =>
      [...text.matchAll(/<button\b(?:(?!<\/?[A-Za-z]).)*?className="([^"]*)"/gs)]
        .filter(([, cls = ""]) => cls.includes("outline-none") && !cls.includes("focus-visible:"))
        .map(() => file),
    );
    expect(bare).toEqual([]);
  });

  it("gives first-run setup a main landmark", () => {
    expect(source(join("routes", "setup.tsx"))).toContain("<main");
  });

  it("keeps the inbox's headings in order: the page's h1, then each item's h2", () => {
    const inbox = sources.filter((s) => s.file.startsWith(join("components", "inbox")));
    expect(inbox.length).toBeGreaterThan(0);
    expect(inbox.filter((s) => s.text.includes("<h3")).map((s) => s.file)).toEqual([]);
  });
});

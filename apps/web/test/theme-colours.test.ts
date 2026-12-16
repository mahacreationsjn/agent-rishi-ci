import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cssToSrgb, type Rgb } from "@/lib/oklch";

/**
 * Both themes stay readable: text in a theme's colours has the 4.5:1 contrast WCAG AA asks of
 * small text, on every surface it is drawn on and on a faint tint of its own colour (badges).
 */
const SRC = join(import.meta.dirname, "../src");
const css = readFileSync(join(SRC, "index.css"), "utf8");

function tokens(selector: string): Map<string, string> {
  const start = css.indexOf(`\n${selector} {`);
  const body = css.slice(start, css.indexOf("\n}", start));
  return new Map(
    [...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1] as string, m[2] as string]),
  );
}

const luminance = (c: Rgb) => {
  const [r, g, b] = c.map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * (r as number) + 0.7152 * (g as number) + 0.0722 * (b as number);
};
const contrast = (a: Rgb, b: Rgb) => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
const mix = (a: Rgb, b: Rgb, part: number) =>
  a.map((v, i) => v * part + (b[i] as number) * (1 - part)) as Rgb;

const SURFACES = ["background", "card", "popover", "sidebar", "muted", "accent", "surface"];
const TEXT = ["foreground", "muted-foreground", "subtle-foreground"];
/** Also text: question cards, editor keywords. */
const ALSO_TEXT = ["chart-2"];
const COLOURED = [
  "primary",
  "destructive",
  "status-running",
  "status-waiting",
  "status-done",
  "status-failed",
  "chart-4",
  "chart-5",
  "diff-add",
  "diff-del",
];

describe.each([
  ["light", ":root"],
  ["dark", ".dark"],
])("%s theme", (_name, selector) => {
  const theme = tokens(selector);
  const colour = (name: string): Rgb => {
    const value = cssToSrgb(theme.get(name) ?? "");
    if (!value) throw new Error(`--${name} is missing in ${selector}`);
    return value;
  };

  it.each([...TEXT, ...ALSO_TEXT, ...COLOURED])(
    "--%s is readable as text on every surface",
    (name) => {
      for (const surface of SURFACES)
        expect(contrast(colour(name), colour(surface)), `on ${surface}`).toBeGreaterThanOrEqual(
          4.5,
        );
    },
  );

  it.each(COLOURED)("--%s is readable on a badge of its own tint", (name) => {
    for (const surface of ["background", "card", "sidebar"]) {
      const badge = mix(colour(name), colour(surface), 0.12);
      expect(contrast(colour(name), badge), `on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("text on the filled buttons and counts is readable", () => {
    expect(contrast(colour("primary-foreground"), colour("primary"))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(colour("background"), colour("status-waiting"))).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps the steps apart: foreground, then muted, then subtle", () => {
    const [strong, muted, subtle] = TEXT.map((n) => contrast(colour(n), colour("background")));
    expect(strong).toBeGreaterThan((muted as number) + 1);
    expect(muted).toBeGreaterThan((subtle as number) + 0.5);
  });

  it("the idle dot stands out from the sidebar", () => {
    expect(contrast(colour("status-idle"), colour("sidebar"))).toBeGreaterThanOrEqual(3);
  });
});

describe("components", () => {
  const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".tsx"))
    .map((file) => ({ file, text: readFileSync(join(SRC, file), "utf8") }));
  const uses = (pattern: RegExp) =>
    sources.flatMap(({ file, text }) => (text.match(pattern) ?? []).map((m) => `${file}: ${m}`));

  it("use the theme's readable steps, not faded text (separators may be fainter)", () => {
    expect(
      uses(
        /\btext-(?:muted-foreground\/[6-9]\d|(?:primary|destructive|status-\w+)\/\d+|sidebar-foreground\/[0-6]\d)\b/g,
      ),
    ).toEqual([]);
  });

  it("use the theme's colours, not a fixed palette", () => {
    expect(uses(/\b(?:bg|text|border)-(?:emerald|amber|orange|yellow)-\d+/g)).toEqual([]);
  });

  it("name every switch for screen readers", () => {
    expect(
      uses(/<Switch\b[\s\S]*?\/>/g).filter((use) => !/aria-label|\bid=|\{\.\.\./.test(use)),
    ).toEqual([]);
  });
});

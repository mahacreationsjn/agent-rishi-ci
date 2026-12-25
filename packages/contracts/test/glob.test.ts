import { describe, expect, it } from "vitest";
import {
  compileGlob,
  globMatches,
  lessonKey,
  matchesScopePattern,
  parseVision,
  SpecScopeFields,
} from "../src";

const matches = (path: string, pattern: string) => globMatches(path, compileGlob(pattern));

describe("path globs", () => {
  it.each([
    ["src/auth/login.ts", "**/auth/**"],
    ["auth/login.ts", "**/auth/**"],
    ["src/payments/charge.ts", "src/payments"],
    ["src/payments", "src/payments"],
    ["src/auth/x.ts", "src/{auth,billing}/**"],
    ["src/billing/x.ts", "src/{auth,billing}/**"],
    ["src/file1.ts", "src/file?.ts"],
    ["src/filea.ts", "src/file[a-c].ts"],
    ["app/[id]/page.tsx", "app/[id]/page.tsx"],
    ["app/{id}/page.tsx", "app/{id}"],
    ["src/a/b/my.test.ts", "src/**.test.ts"],
    ["src/my.test.ts", "src/**.test.ts"],
    ["src/auth/x\u2028.ts", "src/auth/**"],
    ["src/auth/x\n.ts", "src/auth/*"],
  ])("%j matches %s", (path, pattern) => expect(matches(path, pattern)).toBe(true));

  it.each([
    ["src/payments-old/charge.ts", "src/payments"],
    ["src/a/b.ts", "src/*"],
    ["src/author.ts", "**/auth/**"],
    ["src/file12.ts", "src/file?.ts"],
    ["src/filed.ts", "src/file[!d].ts"],
  ])("%j doesn't match %s", (path, pattern) => expect(matches(path, pattern)).toBe(false));

  it("can't be made to run for long, and says when it can't tell", () => {
    const started = performance.now();
    const path = `${"a/".repeat(120)}${"a".repeat(200)}`;
    for (const pattern of [
      `${"**".repeat(100)}!`,
      `${"**/a*".repeat(40)}!`,
      `${"*a".repeat(100)}!`,
    ]) {
      expect(matches(path, pattern)).not.toBe(true);
    }
    expect(matches("x", "{a,b}".repeat(12))).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(2_000);
    const scope = { outOfScopeFiles: ["{a,b}".repeat(12)] };
    expect(SpecScopeFields.safeParse(scope).success).toBe(false);
    expect(matchesScopePattern("x", "?*")).toBe(true);
  });
});

describe("the vision's protected areas", () => {
  const areas = (bullets: string) =>
    parseVision(`## Protected areas\n${bullets}\n\n## Goals\n- x`).protectedAreas;

  it("keeps bullets under a subheading", () => {
    const vision = parseVision(
      "## Protected areas\n### Backend\n- `src/pay/**`\n### Goals\n- auth\n## Goals\n- Grow",
    );
    expect(vision.protectedAreas.globs).toContain("src/pay/**");
    expect(vision.protectedAreas.topics).toEqual(["auth"]);
    expect(vision.goals).toEqual(["Grow"]);
  });

  it("reads every entry of a bullet, whatever explains or emphasises it", () => {
    expect(areas("- auth, payments and billing").topics).toEqual(["auth", "payments", "billing"]);
    expect(areas("- Payments: card handling").topics).toEqual(["payments"]);
    expect(areas("- **Payments**: card code").topics).toEqual(["payments"]);
    expect(areas("- `src/a`, licensing").globs).toEqual(
      expect.arrayContaining(["src/a", "LICENSE"]),
    );
    expect(areas("- the src/pay folder").globs).toEqual(["src/pay"]);
    expect(areas("- **/auth/**").globs).toEqual(["**/auth/**"]);
  });

  it("says which bullet it can't enforce, and survives any word", () => {
    const line = "Anything that changes how customers are charged";
    expect(areas(`- ${line}`)).toEqual({ globs: [], topics: [], unclear: [line] });
    // Two underscores around a word are emphasis.
    expect(areas("- constructor\n- __proto__").topics).toEqual(["constructor", "proto"]);
    expect(areas("- payments").unclear).toBeUndefined();
  });
});

it("cleans up a lesson's end in time that grows with its length", () => {
  const started = performance.now();
  expect(lessonKey(`${"!".repeat(200_000)}x`)).toHaveLength(200_001);
  expect(lessonKey("  Run  the tests. !")).toBe("run the tests");
  expect(performance.now() - started).toBeLessThan(1_000);
});

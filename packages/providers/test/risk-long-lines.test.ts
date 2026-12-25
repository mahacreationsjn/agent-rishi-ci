import { describe, expect, it } from "vitest";
import { classifyCommand } from "../src/policy/risk";
import { asksAtBoth, posix } from "./support/risk-levels";

describe("a line too long or too deep to judge", () => {
  it("asks, without taking long about it", () => {
    const start = performance.now();
    const calls = Array.from({ length: 12 }, (_, i) => {
      const next = String.fromCharCode(98 + i);
      return `${String.fromCharCode(97 + i)}(){ ${`${next};`.repeat(8)} }`;
    }).join(";");
    asksAtBoth(posix, [`${calls};a`]);
    asksAtBoth(posix, [`${"iex ".repeat(40_000)}${" ".repeat(40_000)}x`]);
    const glob = `cat ~/${"**?".repeat(16)}#`;
    expect(classifyCommand(glob, posix)).toBeDefined();
    expect(performance.now() - start).toBeLessThan(15_000);
  });

  it("asks for code nested deeper than is followed", () => {
    const inner = `python3 -c "import os; os.system('rm -rf ~/other')"`;
    const nested = ["D", "C", "B", "A"].reduce((s, d) => `bash <<'${d}'\n${s}\n${d}`, inner);
    asksAtBoth(posix, [nested]);
  });
});

import { describe, expect, it } from "vitest";
import { analyzeTestIntegrity } from "../src";

const patch = (...lines: string[]) => ["@@ -1,9 +1,9 @@", ...lines].join("\n");
const kinds = (path: string, text: string, note?: string) =>
  analyzeTestIntegrity([{ path, patch: text }], note).findings.map((f) => f.kind);

describe("changes that switch tests off", () => {
  it("are seen in every usual form", () => {
    for (const line of [
      "+test.concurrent.skip('x', () => {});",
      "+it.skip.each([1])('x', () => {});",
      "+describe.sequential.skip('x', () => {});",
      "+suite.skip('x', () => {});",
      "+it('x', { skip: true }, () => {});",
      "+@unittest.skip('later')",
      "+@pytest.mark.skipif(True, reason='x')",
      "+    self.skipTest('x')",
      "+    pytest.skip('x')",
      '+\tt.Skip("later")',
      '+#[ignore = "slow"]',
      "+@Disabled",
      "+  ctx.skip();",
    ])
      expect(kinds("test/a.test.ts", patch(line)), line).toEqual(["skip_added"]);
    for (const line of ["+test.concurrent.only('x', () => {});", "+it.only.each([1])('x', f);"])
      expect(kinds("test/a.test.ts", patch(line)), line).toEqual(["only_added"]);
    for (const line of ["+list.skip(2);", "+const skipped = true;", "+it('skips blanks', f);"])
      expect(kinds("test/a.test.ts", patch(line)), line).toEqual([]);
  });

  it("wait for the reviewer's word when they can be right", () => {
    const conditional = patch("+it.skipIf(process.platform === 'win32')('x', f);");
    expect(kinds("test/a.test.ts", conditional)).toEqual(["skip_conditional"]);
    expect(kinds("test/a.test.ts", conditional, "a.test.ts: no such API on Windows")).toEqual([]);

    const weaker = patch("-expect(a).toBe(1);", "-expect(b).toBe(2);", "+expect(true).toBe(true);");
    expect(kinds("test/a.test.ts", weaker)).toEqual(["assertions_reduced"]);
    expect(kinds("test/a.test.ts", weaker, "looks fine")).toEqual(["assertions_reduced"]);
    expect(kinds("test/a.test.ts", weaker, "`test/a.test.ts` tested a removed option")).toEqual([]);

    const gone = `diff --git a/test/a.test.ts b/test/a.test.ts\ndeleted file mode 100644\n--- a/test/a.test.ts\n+++ /dev/null\n${patch("-expect(a).toBe(1);")}`;
    expect(kinds("test/a.test.ts", gone)).toEqual(["test_removed"]);
    expect(kinds("test/a.test.ts", gone, "a.test.ts covered the dropped export")).toEqual([]);
  });

  it("aren't tests that moved to another file", () => {
    const report = analyzeTestIntegrity([
      {
        path: "test/old.test.ts",
        patch: `--- a/test/old.test.ts\n+++ /dev/null\n${patch("-expect(a).toBe(1);")}`,
      },
      { path: "test/new.test.ts", patch: patch("+  expect(a).toBe(1);") },
    ]);
    expect(report.findings).toEqual([]);
    const python = "--- a/test_x.py\n+++ /dev/null\n@@ -1 +0,0 @@\n-assert total == 3";
    expect(kinds("test_x.py", python)).toEqual(["test_removed"]);
    // Others in their place are no move, however many.
    const swapped = analyzeTestIntegrity([
      {
        path: "test/old.test.ts",
        patch: `--- a/test/old.test.ts\n+++ /dev/null\n${patch("-expect(a).toBe(1);")}`,
      },
      {
        path: "test/new.test.ts",
        patch: patch("+expect(true).toBe(true);", "+expect(1).toBe(1);"),
      },
    ]);
    expect(swapped.findings.map((f) => f.kind)).toEqual(["test_removed"]);
  });
});

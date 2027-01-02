import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProcessSupervisor } from "../src/process/supervisor";
import {
  detectRelatedTestAdapter,
  discoverRelatedTests,
  jestAdapter,
  normalizeRepoFiles,
  runRelatedTests,
  vitestAdapter,
} from "../src/workspace/related-tests";

/** Runner related-test adapters and multi-package monorepo discovery (#221). */
describe("related tests runner", () => {
  const dirs: string[] = [];
  const makeDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-rishi-related-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("normalizes repo paths and drops escapes outside cwd", () => {
    const dir = makeDir();
    const out = normalizeRepoFiles(dir, [
      "packages/contracts/src/a.ts",
      "./apps\\server\\test\\a.test.ts",
      join(dir, "apps/web/test/b.test.ts"),
      "../outside.ts",
      "",
      "bad\0path.ts",
    ]);
    expect(out).toEqual([
      "packages/contracts/src/a.ts",
      "apps/server/test/a.test.ts",
      "apps/web/test/b.test.ts",
    ]);
  });

  it("detects vitest, jest, or none (preferring vitest when both exist)", () => {
    const none = makeDir();
    writeFileSync(join(none, "package.json"), JSON.stringify({ name: "plain" }));
    expect(detectRelatedTestAdapter(none)).toBeNull();

    const vitestDir = makeDir();
    writeFileSync(
      join(vitestDir, "package.json"),
      JSON.stringify({ devDependencies: { vitest: "^5.0.0" } }),
    );
    expect(detectRelatedTestAdapter(vitestDir)?.id).toBe("vitest");

    const jestDir = makeDir();
    writeFileSync(
      join(jestDir, "package.json"),
      JSON.stringify({ devDependencies: { jest: "^29.0.0" } }),
    );
    expect(detectRelatedTestAdapter(jestDir)?.id).toBe("jest");

    const both = makeDir();
    writeFileSync(
      join(both, "package.json"),
      JSON.stringify({ devDependencies: { jest: "^29.0.0", vitest: "^5.0.0" } }),
    );
    expect(detectRelatedTestAdapter(both)?.id).toBe("vitest");
  });

  it("parses Vitest marker output and Jest newline list output", () => {
    const dir = makeDir();
    const vitestOut = `some vite log\n__AGENT_RISHI_RELATED__:${JSON.stringify([
      join(dir, "apps/server/test/a.test.ts"),
      "packages/core/test/b.test.ts",
    ])}\n`;
    expect(vitestAdapter.parseDiscovered(vitestOut, dir)).toEqual([
      "apps/server/test/a.test.ts",
      "packages/core/test/b.test.ts",
    ]);
    expect(vitestAdapter.parseDiscovered("no marker here", dir)).toBeNull();

    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/foo.test.js"), "test('x', () => {});");
    expect(
      jestAdapter.parseDiscovered(`${join(dir, "src/foo.test.js")}\n/missing.js\n`, dir),
    ).toEqual(["src/foo.test.js"]);
  });

  it("discovers and runs cross-package tests in a monorepo layout (packages/* -> apps/*)", {
    timeout: 60_000,
  }, async () => {
    const root = makeDir();
    // Link this workspace's node_modules so Vitest runs without network or reinstalling.
    const repoRoot = resolve(import.meta.dirname, "../../..");
    symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"), "junction");

    mkdirSync(join(root, "packages/contracts/src"), { recursive: true });
    mkdirSync(join(root, "apps/server/test"), { recursive: true });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "mono-fixture",
        private: true,
        type: "module",
        devDependencies: { vitest: "^5.1.0" },
      }),
    );
    writeFileSync(
      join(root, "vitest.config.ts"),
      `import { defineConfig } from "vitest/config";
export default defineConfig({
  test: { projects: ["packages/*", "apps/*"] },
});
`,
    );
    writeFileSync(
      join(root, "packages/contracts/package.json"),
      JSON.stringify({
        name: "@fixture/contracts",
        type: "module",
        exports: { ".": "./src/index.ts" },
      }),
    );
    writeFileSync(
      join(root, "packages/contracts/src/math.ts"),
      "export const add = (a: number, b: number) => a + b;\n",
    );
    writeFileSync(join(root, "packages/contracts/src/index.ts"), 'export { add } from "./math";\n');
    writeFileSync(
      join(root, "apps/server/package.json"),
      JSON.stringify({ name: "@fixture/server", type: "module" }),
    );
    writeFileSync(
      join(root, "apps/server/test/calc.test.ts"),
      `import { describe, expect, it } from "vitest";
import { add } from "../../../packages/contracts/src/index";
describe("calc", () => {
  it("adds", () => expect(add(2, 3)).toBe(5));
});
`,
    );
    writeFileSync(
      join(root, "apps/server/test/other.test.ts"),
      `import { describe, expect, it } from "vitest";
describe("other", () => {
  it("passes", () => expect(1).toBe(1));
});
`,
    );

    const supervisor = new ProcessSupervisor();
    const abort = new AbortController();
    const discovered = await discoverRelatedTests(
      supervisor,
      {
        name: "tests.related.discover",
        sessionId: "s1",
        cwd: root,
        changedFiles: [
          "packages/contracts/src/math.ts",
          "packages/contracts/src/deleted.ts",
          "packages/contracts/src/old-name.ts",
        ],
        timeoutMs: 30_000,
      },
      { env: process.env, signal: abort.signal },
    );
    expect(discovered.runner).toBe("vitest");
    expect(discovered.timedOut).toBe(false);
    expect(discovered.error).toBeUndefined();
    expect(discovered.files).toEqual(["apps/server/test/calc.test.ts"]);

    const passed = await runRelatedTests(
      supervisor,
      {
        name: "tests.related.run",
        sessionId: "s1",
        cwd: root,
        runner: "vitest",
        files: discovered.files,
        timeoutMs: 30_000,
      },
      { env: process.env, signal: abort.signal },
    );
    expect(passed.exitCode).toBe(0);

    // Break the exported function and confirm the related run catches it.
    writeFileSync(
      join(root, "packages/contracts/src/math.ts"),
      "export const add = (a: number, b: number) => a - b;\n",
    );
    const failed = await runRelatedTests(
      supervisor,
      {
        name: "tests.related.run",
        sessionId: "s1",
        cwd: root,
        runner: "vitest",
        files: discovered.files,
        timeoutMs: 30_000,
      },
      { env: process.env, signal: abort.signal },
    );
    expect(failed.exitCode).not.toBe(0);
    expect(failed.output).toContain("calc.test.ts");

    // Also verify the symlink removal doesn't touch the workspace's node_modules.
    unlinkSync(join(root, "node_modules"));
  });
});

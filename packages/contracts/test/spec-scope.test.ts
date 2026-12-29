import { describe, expect, it } from "vitest";
import {
  evaluateScopeDeviation,
  FactoryAnalysisReport,
  Investigation,
  matchesScopePattern,
  SpecScopeFields,
} from "../src";

describe("SpecScopeFields and scope deviation", () => {
  it("keeps minimal FactoryAnalysisReport and Investigation backwards compatible", () => {
    const minimal = FactoryAnalysisReport.parse({
      decision: "implement",
      summary: "Add health endpoint",
      spec: "GET /api/health returns 200",
      acceptanceCriteria: ["Returns 200 OK"],
    });
    expect(minimal.affectedModules).toBeUndefined();
    expect(minimal.outOfScopeFiles).toBeUndefined();

    const inv = Investigation.parse({
      kind: "analysis",
      outcome: "implement",
      summary: "Add health endpoint",
      details: "GET /api/health returns 200",
      testPath: null,
      at: "2026-12-13T00:00:00.000Z",
    });
    expect(inv.dependencies).toBeUndefined();
  });

  it("validates structured SpecScopeFields on analysis reports", () => {
    const parsed = SpecScopeFields.parse({
      affectedModules: ["apps/server/src/services/factory"],
      dependencies: [],
      regressionRisks: ["Existing PR merge checks continue to run"],
      outOfScopeFiles: ["apps/desktop/**", "packages/editions/*"],
    });
    expect(parsed.dependencies).toEqual([]);
    expect(parsed.outOfScopeFiles).toHaveLength(2);
    expect(SpecScopeFields.safeParse({ outOfScopeFiles: ["   "] }).success).toBe(false);
  });

  it("matches exact files, directories, and globs accurately", () => {
    expect(matchesScopePattern("./apps/desktop/src/main.ts", "apps/desktop")).toBe(true);
    expect(matchesScopePattern("apps/desktop-other/src/main.ts", "apps/desktop")).toBe(false);
    expect(matchesScopePattern("apps/web/src/App.tsx", "apps/web/**/*.tsx")).toBe(true);
    expect(matchesScopePattern("apps/web/App.tsx", "apps/web/**/*.tsx")).toBe(true);
    expect(matchesScopePattern("apps/web/src/App.ts", "apps/web/**/*.tsx")).toBe(false);
    expect(matchesScopePattern("packages/editions/pro.ts", "packages/editions/*")).toBe(true);
  });

  it("detects out-of-scope file hits and unexpected dependency manifest edits", () => {
    const report = evaluateScopeDeviation({
      changedFiles: [
        "apps/server/src/services/factory/checks.ts",
        "apps/desktop/src/main.ts",
        "pnpm-lock.yaml",
      ],
      affectedModules: ["apps/server/src/services/factory"],
      dependencies: [],
      outOfScopeFiles: ["apps/desktop"],
    });
    expect(report.hasDeviation).toBe(true);
    expect(report.outOfScopeHits).toEqual(["apps/desktop/src/main.ts"]);
    expect(report.dependencyManifestHits).toEqual(["pnpm-lock.yaml"]);

    const clean = evaluateScopeDeviation({
      changedFiles: ["apps/server/src/services/factory/checks.ts", "apps/server/package.json"],
      affectedModules: ["apps/server/src/services/factory", "apps/server/package.json"],
      dependencies: [],
      outOfScopeFiles: ["apps/desktop/**"],
    });
    expect(clean.hasDeviation).toBe(false);
    expect(clean.outOfScopeHits).toEqual([]);
    expect(clean.dependencyManifestHits).toEqual([]);
  });

  it("counts the other package managers' manifests, locks and config", () => {
    const changedFiles = [
      "go.mod",
      "services/api/poetry.lock",
      ".npmrc",
      "Gemfile.lock",
      "uv.lock",
    ];
    const report = evaluateScopeDeviation({
      changedFiles,
      affectedModules: [],
      dependencies: [],
      outOfScopeFiles: [],
    });
    expect(report.dependencyManifestHits).toEqual(changedFiles);
  });

  it("lets the changelog through, which a project's CI may ask for, whatever the spec guessed", () => {
    const check = (file: string) =>
      evaluateScopeDeviation({
        changedFiles: [file],
        outOfScopeFiles: ["CHANGELOG.md", "changes/**", ".changeset/**", "docs/**"],
      }).hasDeviation;
    for (const file of ["CHANGELOG.md", "changes/add-mode.md", ".changeset/red-fox.md"]) {
      expect(check(file), file).toBe(false);
    }
    for (const file of ["docs/guide.md", "changes/build.js"]) expect(check(file), file).toBe(true);
  });
});

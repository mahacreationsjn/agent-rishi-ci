import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FireRequest } from "../src/services/automations/executor";
import { withHygieneReport } from "../src/services/automations/hygiene-report";
import { renderTemplate } from "../src/services/automations/prompt";
import { removeTree } from "./support/remove-tree";

/** The last week's changes of a real repository, checked without a model (§10). */
describe("the hygiene report of a run", () => {
  const now = new Date("2026-12-15T05:00:00Z");
  let dir: string;

  const git = (at: string, ...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Dev",
        GIT_AUTHOR_EMAIL: "dev@example.com",
        GIT_COMMITTER_NAME: "Dev",
        GIT_COMMITTER_EMAIL: "dev@example.com",
        GIT_AUTHOR_DATE: at,
        GIT_COMMITTER_DATE: at,
      },
      stdio: "pipe",
    });
  const commit = (at: string, files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    git(at, "add", "-A");
    git(at, "commit", "-q", "-m", "work");
  };
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `v${i};\n`).join("");
  const report = async (prompt = "{{hygiene.report}}", over: object = {}) => {
    const req = {
      automation: { action: { type: "start_session", prompt } },
      project: { path: dir, isGitRepo: true, defaultBranch: "main", ...over },
      vars: { date: "2026-12-15" },
    } as unknown as FireRequest;
    return renderTemplate(prompt, (await withHygieneReport(req, now)).vars);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-rishi-hygiene-"));
    git("2026-11-01T00:00:00Z", "init", "-q", "-b", "main");
  });
  afterEach(() => removeTree(dir));

  it("lists what the week added, with file sizes, and nothing older", async () => {
    commit("2026-11-01T00:00:00Z", {
      "src/old.ts": "// TODO: from long ago\n",
      "src/big.ts": lines(390),
    });
    commit("2026-12-12T00:00:00Z", {
      "src/new.ts": "// FIXME: later\n",
      "src/big.ts": lines(420),
      "README.md": `${lines(900)}TODO\n`,
    });
    const text = await report();
    expect(text).toContain("2 code files changed");
    expect(text).toContain("`src/new.ts`");
    expect(text).toContain("`src/big.ts` has 420 lines");
    expect(text).not.toContain("old.ts");
    expect(text).not.toContain("README");
  });

  it("looks at the whole of a project younger than a week", async () => {
    commit("2026-12-14T00:00:00Z", { "src/new.ts": "// TODO: first\n" });
    expect(await report()).toContain("`src/new.ts`");
  });

  it("says when a week changed nothing, or when it can't be read", async () => {
    commit("2026-11-01T00:00:00Z", { "src/old.ts": "a;\n" });
    expect(await report()).toContain("No code changed");
    expect(await report(undefined, { path: join(dir, "gone") })).toContain("couldn't be read");
  });

  it("is made only for a prompt that asks for it", async () => {
    const req = {
      automation: { action: { type: "start_session", prompt: "Tidy up ({{date}})" } },
      vars: {},
    } as unknown as FireRequest;
    expect(await withHygieneReport(req, now)).toBe(req);
  });
});

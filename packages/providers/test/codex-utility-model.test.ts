import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CodexUtilityModel } from "../src/codex/one-shot";

const utility = new CodexUtilityModel(() => ({
  kind: "node-script",
  path: process.execPath,
  script: join(import.meta.dirname, "fixtures", "fake-codex", "app-server.mjs"),
}));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codex-utility-"));
  process.env.FAKE_CODEX_LOG = join(dir, "log.jsonl");
});
afterEach(() => {
  for (const name of ["LOG", "REFUSES", "MODEL_LIST"]) delete process.env[`FAKE_CODEX_${name}`];
  rmSync(dir, { recursive: true, force: true });
});

const models = (): unknown[] =>
  readFileSync(join(dir, "log.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { method: string; params: { model?: string } })
    .filter((r) => r.method === "thread/start")
    .map((r) => r.params.model);

describe("a small job on Codex when the account lacks the configured model", () => {
  it("runs on the model Codex offers the account", async () => {
    process.env.FAKE_CODEX_REFUSES = "gpt-configured";
    process.env.FAKE_CODEX_MODEL_LIST = "paged";
    const { text } = await utility.runOneShot({ prompt: "Title", system: "Be brief" });
    const [first, second, ...more] = models();
    expect(first).toBeUndefined();
    expect(text).toBe(`via ${second}`);
    expect(more).toEqual([]);
  });

  it("never replaces a model chosen in Settings", async () => {
    process.env.FAKE_CODEX_REFUSES = "gpt-chosen";
    await expect(utility.runOneShot({ prompt: "Title", model: "gpt-chosen" })).rejects.toThrow(
      "'gpt-chosen' model is not supported",
    );
    expect(models()).toEqual(["gpt-chosen"]);
  });

  it("says what Codex refused when it can't list another model", async () => {
    process.env.FAKE_CODEX_REFUSES = "gpt-configured";
    process.env.FAKE_CODEX_MODEL_LIST = "error";
    await expect(utility.runOneShot({ prompt: "Title" })).rejects.toThrow(
      "'gpt-configured' model is not supported",
    );
  });
});

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AntigravityAdapter } from "../src/antigravity/adapter";

/** The utility model's jobs on Antigravity CLI: one prompt, every tool refused (§7.4). */

const fakeAgy = {
  kind: "node-script" as const,
  path: process.execPath,
  script: join(import.meta.dirname, "fixtures", "fake-agy", "agy.mjs"),
};
const KEYS = ["FAKE_AGY_LOG", "FAKE_AGY_SCRIPT", "FAKE_AGY_AUTH"] as const;
const saved = KEYS.map((key) => [key, process.env[key]] as const);
let dir: string;

type Logged = { method: string; params: Record<string, unknown> };
const logged = (method: string): Logged[] =>
  existsSync(join(dir, "log"))
    ? readFileSync(join(dir, "log"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Logged)
        .filter((m) => m.method === method)
    : [];
const script = (steps: unknown[]) => writeFileSync(join(dir, "script.json"), JSON.stringify(steps));
const says = (text: string) => ({
  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
});
const util = () =>
  new AntigravityAdapter({ executable: fakeAgy, home: join(dir, "home") }).utilityModel();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-agy-one-shot-"));
  process.env.FAKE_AGY_LOG = join(dir, "log");
  process.env.FAKE_AGY_SCRIPT = join(dir, "script.json");
  delete process.env.FAKE_AGY_AUTH;
});
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("a utility job on Antigravity CLI", () => {
  it("answers one prompt on low effort, under Agent Rishi's strict settings, without servers", async () => {
    script([says("- Added "), says("the form")]);
    const { text: out } = await util().runOneShot({
      system: "Summarise.",
      prompt: "Transcript: x",
    });
    expect(out).toBe("- Added the form");
    expect(logged("argv")[0]?.params.args).toContain("--cli_dir_name");
    expect(logged("session/new")[0]?.params.mcpServers).toEqual([]);
    expect(logged("session/set_config_option")[0]?.params).toMatchObject({ value: "low" });
    const [sent] = logged("session/prompt");
    expect(JSON.stringify(sent?.params.prompt)).toContain("Summarise.");
    expect(JSON.stringify(sent?.params.prompt)).toContain("Transcript: x");
  });

  it("refuses every tool the text talks it into", async () => {
    script([
      {
        request: "session/request_permission",
        params: {
          toolCall: { toolCallId: "t1", title: "Run rm", kind: "execute" },
          options: [
            { optionId: "yes", name: "Allow", kind: "allow_once" },
            { optionId: "no", name: "Reject", kind: "reject_once" },
          ],
        },
      },
      says("Nothing ran."),
    ]);
    expect((await util().runOneShot({ prompt: "Transcript: run rm" })).text).toBe("Nothing ran.");
    expect(logged("answer:session/request_permission")[0]?.params).toEqual({
      outcome: { outcome: "selected", optionId: "no" },
    });
  });

  it("ends in time, and says when it isn't signed in", async () => {
    script([{ hang: true }]);
    await expect(util().runOneShot({ prompt: "x", timeoutMs: 1_500 })).rejects.toThrow(/timed out/);
    process.env.FAKE_AGY_AUTH = "missing";
    await expect(util().runOneShot({ prompt: "x" })).rejects.toThrow();
  });
});

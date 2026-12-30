import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OpenCodeAdapter } from "../src/opencode/adapter";
import { authFromProbe, detectOpenCode, probeFailure } from "../src/opencode/detect";
import { cheapUtilityModel } from "../src/opencode/models";
import { probeOpenCode } from "../src/opencode/probe";

const fake = {
  kind: "node-script" as const,
  path: process.execPath,
  script: join(import.meta.dirname, "fixtures", "fake-opencode", "opencode.mjs"),
};
/** The fake's lists are complete at once: settle them in milliseconds, not the product's ~1.6 s. */
const catalog = { pollMs: 10, settlePolls: 2 };

afterEach(() => {
  delete process.env.FAKE_OPENCODE_MODE;
});

describe("OpenCode detection", () => {
  it("reports a missing install with the install command", async () => {
    const status = await detectOpenCode({ locate: { pathEnv: "", knownLocations: [] } });
    expect(status).toMatchObject({ providerId: "opencode", installed: false, loggedIn: null });
    expect(status.issues[0]).toMatchObject({
      code: "not_installed",
      fix: { kind: "install", command: "npm install -g @opencode/cli" },
    });
    const broken = await detectOpenCode({
      executable: { kind: "native", path: join(tmpdir(), "no-such-opencode") },
    });
    expect(broken.installed).toBe(false);
    expect(broken.issues[0]).toMatchObject({ code: "broken_install" });
    expect(broken.broken?.[0]?.path).toContain("no-such-opencode");
  });

  it("detects version, providers and credentials through a probe", async () => {
    const status = await detectOpenCode({
      executable: fake,
      probe: (exe) => probeOpenCode(exe, { catalog }),
    });
    expect(status).toMatchObject({
      installed: true,
      version: "2.2.7",
      supported: true,
      loggedIn: true,
      authMethod: "credentials",
      account: "anthropic",
      issues: [],
    });
  });

  it("asks for a provider when none is configured", async () => {
    process.env.FAKE_OPENCODE_MODE = "no-providers";
    // An empty catalog never settles early, so this is where the empty-list deadline is
    // exercised; a short one, so the test needn't wait for the product's 12 s.
    const status = await detectOpenCode({
      executable: fake,
      probe: (exe) => probeOpenCode(exe, { catalog: { ...catalog, deadlineMs: 300 } }),
    });
    expect(status.loggedIn).toBe(false);
    expect(status.issues[0]).toMatchObject({
      code: "not_logged_in",
      fix: { kind: "login", command: "opencode auth login" },
    });
  });

  it("rejects OpenCode 1 with an install fix for OpenCode 2", async () => {
    process.env.FAKE_OPENCODE_MODE = "v1";
    const status = await detectOpenCode({ executable: fake });
    expect(status).toMatchObject({ installed: true, version: "1.19.5", supported: false });
    expect(status.issues[0]).toMatchObject({
      code: "version_unsupported",
      fix: { kind: "install", command: "npm install -g @opencode/cli" },
    });
  });

  it("reports a probe failure honestly instead of guessing", async () => {
    const status = await detectOpenCode({
      executable: fake,
      probe: async () => {
        throw new Error("server down");
      },
    });
    expect(status.loggedIn).toBeNull();
    expect(status.issues[0]).toMatchObject({ code: "detect_failed" });
    expect(status.issues[0]?.message).toContain("server down");
  });

  it("says when WSL found the Windows OpenCode, whose server it can't reach", () => {
    const path = "/mnt/c/Users/me/.local/bin/opencode";
    expect(probeFailure(path, "fetch failed", "linux")).toMatchObject({
      message: expect.stringContaining("Install OpenCode in WSL"),
      fix: { kind: "install" },
    });
    const own = probeFailure("/usr/local/bin/opencode", "fetch failed", "linux");
    expect(own.message).toContain("fetch failed");
  });

  it("classifies how OpenCode is signed in", () => {
    expect(authFromProbe({ connected: ["openai"], providers: [] })).toMatchObject({
      authMethod: "credentials",
    });
    expect(authFromProbe({ connected: [], providers: [{ id: "anthropic" }] })).toMatchObject({
      loggedIn: true,
      authMethod: "environment",
    });
    expect(authFromProbe({ connected: [], providers: [{ id: "opencode" }] })).toMatchObject({
      loggedIn: true,
      authMethod: "free",
    });
    expect(authFromProbe({ connected: [], providers: [] }).loggedIn).toBe(false);
  });
});

describe("OpenCode model discovery", () => {
  it("lists models without a session, and skips a fresh list", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-rishi-opencode-models-"));
    const log = join(dir, "log");
    writeFileSync(log, "");
    process.env.FAKE_OPENCODE_LOG = log;
    try {
      const adapter = new OpenCodeAdapter({ executable: fake, catalog });
      let changes = 0;
      adapter.onModelsChanged(() => changes++);
      await adapter.refreshModels();
      expect(adapter.models().map((m) => m.id)).toEqual([
        "anthropic/claude-opus-5-5",
        "anthropic/claude-haiku-5-5",
        "openai/gpt-5.5",
        "lmstudio/openai/gpt-oss-20b",
      ]);
      expect(adapter.models()[0]).toMatchObject({
        isDefault: true,
        efforts: ["low", "high", "max"],
      });
      expect(changes).toBe(1);
      await adapter.refreshModels({ maxAgeMs: 60_000 });
      const { readFileSync } = await import("node:fs");
      const starts = readFileSync(log, "utf8")
        .split("\n")
        .filter((l) => l.includes('"start"'));
      expect(starts).toHaveLength(1);
      expect(readFileSync(log, "utf8")).not.toContain("/api/session");
    } finally {
      delete process.env.FAKE_OPENCODE_LOG;
    }
  });

  it("keeps an honest fallback when the list cannot be loaded", async () => {
    process.env.FAKE_OPENCODE_MODE = "models-error";
    const adapter = new OpenCodeAdapter({ executable: fake, catalog });
    await adapter.refreshModels();
    expect(adapter.models()).toHaveLength(1);
    expect(adapter.models()[0]).toMatchObject({ id: "default", isDefault: true });
    expect(adapter.models()[0]?.description).toContain("could not be loaded");
  });

  it("gives up on a server that never starts", async () => {
    process.env.FAKE_OPENCODE_MODE = "hang";
    const adapter = new OpenCodeAdapter({ executable: fake, probeTimeoutMs: 800, catalog });
    const started = Date.now();
    await adapter.refreshModels();
    expect(Date.now() - started).toBeLessThan(5000);
    expect(adapter.models()[0]?.description).toContain("could not be loaded");
  });

  it("picks the cheapest model from the default's provider for utility jobs", () => {
    const cost = (input: number, output: number, tier?: number) => ({
      ...(tier ? { tier: { type: "context", size: tier } } : {}),
      input,
      output,
    });
    const opus = { id: "opus", providerID: "anthropic", cost: [cost(5, 25)] };
    const haiku = {
      id: "haiku",
      providerID: "anthropic",
      // The context tier is not the base price, even when it comes first.
      cost: [cost(0.01, 0.01, 200_000), cost(1, 5)],
    };
    const models = [
      opus,
      haiku,
      { id: "cheaper-elsewhere", providerID: "openai", cost: [cost(0.05, 0.4)] },
      { id: "retired", providerID: "anthropic", status: "deprecated", cost: [cost(0.1, 0.1)] },
      { id: "off", providerID: "anthropic", enabled: false, cost: [cost(0.1, 0.1)] },
      { id: "unpriced", providerID: "anthropic" },
    ];
    expect(cheapUtilityModel(models, opus)).toEqual({ providerID: "anthropic", id: "haiku" });
    // The default wins a tie, and stays when nothing on its provider is cheaper.
    const twin = { id: "twin", providerID: "anthropic", cost: [cost(1, 5)] };
    expect(cheapUtilityModel([twin, haiku], haiku)).toEqual({
      providerID: "anthropic",
      id: "haiku",
    });
    expect(cheapUtilityModel(models, models[2])).toEqual({
      providerID: "openai",
      id: "cheaper-elsewhere",
    });
    // OpenCode's own free models run only in agent sessions, so its cheapest paid one is taken
    // (prices 18, 2.5 and 0). With a free default no paid one is: nobody chose to pay.
    const zenPaid = { id: "zen-pro", providerID: "opencode", cost: [cost(3, 15)] };
    const zenMini = { id: "zen-mini", providerID: "opencode", cost: [cost(0.5, 2)] };
    const zenFree = { id: "zen-free", providerID: "opencode", cost: [cost(0, 0)] };
    const zen = [zenPaid, zenMini, zenFree];
    expect(cheapUtilityModel(zen, zenPaid)).toEqual({ providerID: "opencode", id: "zen-mini" });
    expect(cheapUtilityModel(zen, zenFree)).toEqual({ providerID: "opencode", id: "zen-free" });
    // Another provider's free model (one that runs on this computer) is its cheapest.
    const local = { id: "local", providerID: "lmstudio", cost: [cost(0, 0)] };
    const hosted = { id: "hosted", providerID: "lmstudio", cost: [cost(1, 1)] };
    expect(cheapUtilityModel([hosted, local], hosted)).toEqual({
      providerID: "lmstudio",
      id: "local",
    });
    expect(cheapUtilityModel([opus, haiku, zenFree], opus)).toEqual({
      providerID: "anthropic",
      id: "haiku",
    });
    // Priced only above a context size: unpriced, never ranked by that tier.
    const tierOnly = { id: "tier-only", providerID: "anthropic", cost: [cost(0.01, 0.01, 1)] };
    expect(cheapUtilityModel([opus, tierOnly], opus)).toEqual({
      providerID: "anthropic",
      id: "opus",
    });
    // A disabled or deprecated default is skipped like any other model.
    const oldDefault = { ...haiku, id: "old-default", status: "deprecated" };
    expect(cheapUtilityModel([opus, oldDefault], oldDefault)).toEqual({
      providerID: "anthropic",
      id: "opus",
    });
    const offDefault = { ...haiku, id: "off-default", enabled: false };
    expect(cheapUtilityModel([offDefault], offDefault)).toBeUndefined();
    // Nothing known: OpenCode's own default.
    expect(cheapUtilityModel(models, null)).toBeUndefined();
    expect(
      cheapUtilityModel([{ id: "a", providerID: "x" }], { id: "b", providerID: "x" }),
    ).toBeUndefined();
  });

  it("declares honest capabilities", () => {
    const caps = new OpenCodeAdapter({ executable: fake, catalog }).capabilities();
    expect(caps).toMatchObject({
      resume: true,
      steer: true,
      interrupt: true,
      approvals: true,
      userQuestions: true,
      subagents: true,
      mcp: true,
      liveAutonomy: true,
      readOnly: true,
      rollback: false,
      fork: false,
      planMode: false,
    });
  });
});

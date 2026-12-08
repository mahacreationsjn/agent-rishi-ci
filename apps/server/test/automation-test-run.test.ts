import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutomationTestRunResponse } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "../src";
import { removeTree } from "./support/remove-tree";

const TOKEN = "f".repeat(64);

describe("Automation Test Run simulation", () => {
  let home: string;
  let dataDir: string;
  let server: RunningServer;
  let projectId: string;

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${server.url}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, json: () => JSON.parse(text) as Record<string, unknown> };
  };

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "agent-rishi-autotest-"));
    dataDir = join(home, "data");
    mkdirSync(join(home, "work", "app"), { recursive: true });
    mkdirSync(join(dataDir, "profiles"), { recursive: true });
    writeFileSync(
      join(dataDir, "profiles", "restricted.yaml"),
      [
        "version: 1",
        "name: Restricted",
        "allow:",
        "  code-agent:",
        "    - source: sign-in:fake",
        '      models: ["*"]',
      ].join("\n"),
    );

    server = await startServer({
      port: 0,
      dataDir,
      token: TOKEN,
      runner: false,
      secrets: "memory",
      checkSetupOnStart: false,
      enableFakeProvider: true,
      userHome: join(home, "user"),
    });

    const made = await call("POST", "/projects", {
      source: { type: "local", path: join(home, "work", "app") },
    });
    projectId = (made.json() as { project: { id: string } }).project.id;
    await call("PATCH", "/settings", {
      automations: { enabled: true },
      providers: { agent: { provider: "fake" } },
      models: { profile: "restricted" },
    });
    await call("PATCH", `/projects/${projectId}/automations/settings`, { enabled: true });
  });

  afterEach(async () => {
    await server.close();
    await removeTree(home);
  });

  it("simulates role, connection, model, permissions, and budget without persisting runs or side effects", async () => {
    const created = await call("POST", "/automations", {
      projectId,
      name: "PR Review Helper",
      trigger: {
        type: "event",
        event: "pr.opened",
        filter: { labels: ["needs-review"] },
      },
      action: {
        type: "start_session",
        prompt: "Review PR #{{pr.number}}: {{pr.title}}",
        provider: "fake",
        autonomy: "read_only",
      },
      workKey: "automation:pr-review:{{pr.number}}",
      enabled: true,
    });
    const automationId = (created.json() as { automation: { id: string } }).automation.id;

    // 1. Matching sample trigger -> would_run with exact role, connection, model, permissions, budget
    const okRes = await call("POST", `/automations/${automationId}/test-run`, {
      projectId,
      sample: {
        event: "pr.opened",
        prNumber: 77,
        prTitle: "Fix retry loop",
        labels: ["needs-review"],
      },
    });
    expect(okRes.status).toBe(200);
    const parsedOk = AutomationTestRunResponse.parse(okRes.json());
    expect(parsedOk).toMatchObject({
      outcome: "would_run",
      triggerMatched: true,
      role: "agent",
      connection: { source: "sign-in:fake", id: null },
      model: { provider: "fake", allowedByPolicy: true, available: true },
      permissions: { autonomy: "read_only" },
      budget: { held: false },
      rendered: {
        workKey: "automation:pr-review:77",
        promptPreview: "Review PR #77: Fix retry loop",
      },
      sideEffects: {
        githubWrites: 0,
        externalMessages: 0,
        modelCalls: 0,
        persistedRuns: 0,
      },
    });

    // 2. Non-matching label filter -> would_skip upfront
    const skipRes = await call("POST", `/automations/${automationId}/test-run`, {
      projectId,
      sample: { event: "pr.opened", prNumber: 78, labels: ["docs"] },
    });
    const parsedSkip = AutomationTestRunResponse.parse(skipRes.json());
    expect(parsedSkip.outcome).toBe("would_skip");
    expect(parsedSkip.triggerMatched).toBe(false);
    expect(parsedSkip.skipReason).toBe("filter_mismatch");

    // 3. Policy misconfiguration (action requests disallowed provider `codex` with no fallback)
    writeFileSync(
      join(dataDir, "profiles", "none.yaml"),
      ["version: 1", "name: Allow None", "allow:", "  code-agent: []"].join("\n"),
    );
    await call("PATCH", "/settings", { models: { profile: "none" } });
    const badPolicy = await call("POST", `/automations/${automationId}/test-run`, {
      projectId,
      sample: { event: "pr.opened", prNumber: 79, labels: ["needs-review"] },
    });
    const parsedBad = AutomationTestRunResponse.parse(badPolicy.json());
    expect(parsedBad.outcome).toBe("would_fail_policy");
    expect(parsedBad.issues.length).toBeGreaterThan(0);

    // Verify ZERO runs or sessions were persisted by the simulations!
    const runs = server.services.automations.runs.list({ projectId });
    expect(runs).toEqual([]);
    expect(server.services.sessionRepo.list({ projectId })).toEqual([]);
  });
});

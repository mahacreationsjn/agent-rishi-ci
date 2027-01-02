import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxItem, PlanningRun, WaitingViewResponse } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "../src";
import { startSession } from "../src/mcp/tools/pm/sessions";
import { whyWaiting } from "../src/mcp/tools/pm/status";
import { hasAuthHeader } from "./support/connection-env";
import { removeTree } from "./support/remove-tree";

const TOKEN = "a".repeat(64);

describe("Why is this waiting? single view & grouped outage auto-resume", () => {
  let home: string;
  let dataDir: string;
  let server: RunningServer;
  let projectId: string;
  let sarvamId: string;

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${server.url}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, json: () => JSON.parse(text) as Record<string, unknown> };
  };

  const pmCtx = () =>
    ({
      services: server.services,
      role: "pm",
      caller: "mcp",
      signal: new AbortController().signal,
      projectId,
      sessionId: null,
    }) as never;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "agent-rishi-waiting-"));
    dataDir = join(home, "data");
    mkdirSync(join(home, "work", "app"), { recursive: true });
    mkdirSync(join(dataDir, "profiles"), { recursive: true });
    writeFileSync(
      join(dataDir, "profiles", "sarvam-only.yaml"),
      [
        "version: 1",
        "name: Sarvam Only",
        "allow:",
        "  code-agent:",
        "    - source: sarvam-ai",
        '      models: ["sarvam-105b"]',
      ].join("\n"),
    );

    server = await startServer({
      port: 0,
      dataDir,
      token: TOKEN,
      runner: false,
      secrets: "memory",
      checkSetupOnStart: false,
      userHome: join(home, "user"),
      connections: {
        fetch: (async (url: string | URL | Request, init?: RequestInit) => {
          const target = String(url);
          // Like the real one: no model list without a key, so a list proves the key.
          if (!hasAuthHeader(new Headers(init?.headers))) {
            return new Response("{}", { status: 401 });
          }
          if (target.endsWith("/models")) {
            return new Response(JSON.stringify({ data: [{ id: "sarvam-105b" }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: "assistant",
                    tool_calls: [
                      {
                        id: "call_1",
                        type: "function",
                        function: { name: "add_numbers", arguments: '{"a":17,"b":25}' },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }) as typeof fetch,
      },
    });

    const made = await call("POST", "/projects", {
      source: { type: "local", path: join(home, "work", "app") },
    });
    projectId = (made.json() as { project: { id: string } }).project.id;

    const key = await call("POST", "/vault/items", {
      kind: "api-credential",
      name: "Sarvam Key",
      provider: "sarvam-ai",
      value: "sk-sarvam-test-key",
    });
    const conn = await call("POST", "/connections", {
      name: "Sarvam AI",
      provider: "sarvam-ai",
      vaultItemId: key.json().id,
    });
    sarvamId = (conn.json() as { id: string }).id;
    await call("PATCH", "/settings", { models: { profile: "sarvam-only" } });
  });

  afterEach(async () => {
    await server.close();
    await removeTree(home);
  });

  it("shows last completed step, blocker, clearing event/person, groups 10 outage runs into 1 notice, and auto-resumes", async () => {
    // Drop Sarvam below verified to simulate an outage.
    server.database.client.exec(
      `UPDATE connections SET level = 'credential_found', verified_at = NULL WHERE id = '${sarvamId}'`,
    );

    // Queue 10 independent runs blocked by the same Sarvam AI outage.
    const queuedIds: string[] = [];
    for (let i = 1; i <= 10; i++) {
      const res = (await startSession.handler(
        {
          prompt: `Review task #${i}`,
          purpose: `Review task #${i}`,
          workKey: `request:task-${i}`,
          connectionId: sarvamId,
          model: "sarvam-105b",
        },
        pmCtx(),
      )) as { status: string; sessionId: string };
      expect(res.status).toBe("queued");
      queuedIds.push(res.sessionId);
    }

    // Also add one planning run awaiting owner approval (requires user action).
    const now = new Date().toISOString();
    const planRun = PlanningRun.parse({
      id: "00000000-0000-4000-8000-000000000901",
      projectId,
      goal: "Approve billing plan",
      targetBudgetUsd: 10,
      stage: "approval",
      status: "awaiting_approval",
      reason: null,
      context: [],
      reports: [
        {
          id: "rep-1",
          projectId,
          runId: "00000000-0000-4000-8000-000000000901",
          stepId: "review",
          roleId: "planning-reviewer",
          schemaVersion: 1,
          inputReportIds: [],
          kind: "review",
          recordedAt: now,
          report: {
            planVersion: 1,
            verdict: "approved",
            summary: "Ready for approval",
            blockingFindings: [],
          },
        },
      ],
      planProvider: "claude",
      reviewsDispatched: 1,
      automaticCycles: 0,
      active: null,
      approval: null,
      approvedRepository: null,
      workspaceOutput: null,
      claimedTask: null,
      createdAt: now,
      updatedAt: now,
    });
    server.services.store.append([
      { type: "planning_run.updated", sessionId: null, payload: { run: planRun } },
    ]);

    await new Promise((r) => setTimeout(r, 40));

    // Check single unified view via HTTP and PM tool.
    const httpView = await call("GET", `/waiting?projectId=${projectId}`);
    expect(httpView.status).toBe(200);
    const view = WaitingViewResponse.parse(httpView.json());
    expect(view.items).toHaveLength(11);
    expect(view.actionRequiredCount).toBe(1);
    expect(view.autoResumeCount).toBe(10);

    const outageGroup = view.groups.find((g) => g.blockerKey === `connection:${sarvamId}`);
    expect(outageGroup).toMatchObject({
      blockerKind: "connection_outage",
      count: 10,
      autoResumes: true,
      actionRequired: false,
    });

    const planningEntry = view.items.find((i) => i.kind === "planning");
    expect(planningEntry).toMatchObject({
      lastCompletedStep: "Planning review report recorded",
      blockerKind: "approval",
      actionRequired: true,
      autoResumes: false,
    });

    const pmView = WaitingViewResponse.parse(await whyWaiting.handler({}, pmCtx()));
    expect(pmView.items).toHaveLength(11);

    // Verify ONLY ONE grouped Inbox notice exists for all 10 outage runs (and doesn't ask for owner action).
    const outageNotices = server.services.inbox
      .list()
      .filter((i) => i.id.startsWith("waiting-outage:"));
    expect(outageNotices).toHaveLength(1);
    expect(outageNotices[0]).toMatchObject({
      notify: "factory",
      priority: "low",
      status: "open",
    });
    expect(outageNotices[0]?.body).toContain("10 runs paused");

    // Connection recovers -> Rishi automatically resumes all 10 runs and resolves the outage notice!
    await server.services.connections.check(sarvamId);
    await new Promise((r) => setTimeout(r, 80));

    for (const id of queuedIds) {
      expect(server.services.sessions.detail(id).session.status).not.toBe("queued");
    }
    const openOutageNotices = server.services.inbox
      .list()
      .filter((i) => i.id.startsWith("waiting-outage:"));
    expect(openOutageNotices).toHaveLength(0);
  });

  it("links a run held by a budget to a card only when it is that budget's", () => {
    const now = new Date().toISOString();
    const card = (budgetId: string) =>
      InboxItem.parse({
        id: `stop-${budgetId}`,
        kind: "budget_stop",
        status: "open",
        priority: "high",
        notify: "needs_you",
        title: "Budget reached",
        body: "Its limit is reached.",
        projectId: null,
        sessionId: null,
        threadId: null,
        itemId: null,
        requestId: null,
        issue: null,
        pr: null,
        automationRunId: null,
        budget: {
          budgetId,
          episodeId: `episode-${budgetId}`,
          period: "2026-12-14",
          timezone: "UTC",
          sessionId: null,
          spentUsd: 2,
          limitUsd: 1,
          scopeLabel: "Daily",
        },
        createdAt: now,
        updatedAt: now,
        resolvedAt: null,
        resolution: null,
      });
    const run = PlanningRun.parse({
      id: "00000000-0000-4000-8000-000000000902",
      projectId,
      goal: "Plan the release",
      targetBudgetUsd: 10,
      stage: "research",
      status: "waiting_budget",
      reason: "usage_budget",
      context: [],
      reports: [],
      planProvider: null,
      reviewsDispatched: 0,
      automaticCycles: 0,
      active: null,
      approval: null,
      approvedRepository: null,
      workspaceOutput: null,
      claimedTask: null,
      createdAt: now,
      updatedAt: now,
    });
    const { inbox, store, waiting } = server.services;
    inbox.put(card("one"));
    // Read at once: without a runner the run soon waits for a model instead.
    store.append([{ type: "planning_run.updated", sessionId: null, payload: { run } }]);
    expect(waiting.snapshot().items[0]).toMatchObject({
      blockerKind: "budget",
      inboxItemId: "stop-one",
    });
    inbox.put(card("two"));
    expect(waiting.snapshot().items[0]?.inboxItemId).toBeNull();
  });
});

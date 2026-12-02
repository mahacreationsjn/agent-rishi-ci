import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VideoJobStatus, VideoJobsResponse } from "@agent-rishi/contracts";
import { MediaEngineRegistry, type VideoEngine } from "@agent-rishi/providers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type RunningServer, startServer } from "../src";
import { usageLedger } from "../src/db/schema-usage";
import { sessionSnapshot } from "../src/services/sessions/snapshot";
import { sampleSession, sampleSessionEvent } from "./helpers";
import { removeTree } from "./support/remove-tree";

const token = "v".repeat(64);
const clip = Buffer.from("xxxxftypisom");
const engine: VideoEngine = {
  kind: "video",
  id: "gemini",
  label: "Test Gemini",
  defaultModel: "test-video",
  capabilities: { requiresApiKey: false },
  detect: async () => ({ available: true, credentialId: "owner" }),
  supports: () => true,
  generate: vi.fn(async () => ({ state: "accepted", reference: "task" }) as const),
  status: async () => ({ state: "ready", bytes: clip, costUsd: 0.25 }),
};

describe("video tool delivery and owner status", () => {
  let server: RunningServer;
  let root: string;
  let workspace: string;

  const api = (method: string, path: string, body?: unknown) =>
    fetch(`${server.url}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "rishi-video-e2-"));
    workspace = join(root, "workspace");
    mkdirSync(workspace);
    server = await startServer({
      port: 0,
      dataDir: join(root, "data"),
      token,
      runner: false,
      secrets: "memory",
      checkSetupOnStart: false,
      videoEngines: new MediaEngineRegistry("video", [engine]),
    });
    const session = { ...sampleSession, cwd: workspace };
    server.services.store.append([
      { type: "session.created", sessionId: session.id, payload: { session } },
      ...sampleSessionEvent().slice(1),
    ]);
  });

  afterAll(async () => {
    await server?.close();
    if (root) removeTree(root);
  });

  it("queues through the scoped tool and publishes a single artifact, notice and usage receipt", async () => {
    const caller = {
      role: "agent",
      sessionId: sampleSession.id,
      projectId: null,
      caller: "mcp",
      signal: new AbortController().signal,
    } as const;
    const { tools } = server.services;
    expect(tools.list("agent", caller).map((item) => item.name)).not.toContain("generate_video");
    expect((await api("PATCH", "/settings", { videoGeneration: { mode: "auto" } })).status).toBe(
      200,
    );
    expect(tools.list("agent", caller).map((item) => item.name)).toContain("generate_video");

    const request = { requestKey: "clip", prompt: "An animated paper airplane" };
    const first = await tools.call("generate_video", request, caller);
    expect(first.isError, first.text).toBe(false);
    const receipt = VideoJobStatus.parse(JSON.parse(first.text));
    const retry = await tools.call("generate_video", request, caller);
    expect(VideoJobStatus.parse(JSON.parse(retry.text)).jobId).toBe(receipt.jobId);
    await vi.waitFor(async () => {
      await server.services.video.tick();
      expect(server.services.video.status(sampleSession.id, receipt.jobId).state).toBe("completed");
    });
    const jobList = VideoJobsResponse.parse(await (await api("GET", "/videos/jobs")).json());
    expect(jobList[0]).toMatchObject({
      state: "completed",
      connection: "gemini",
      artifactId: receipt.jobId,
    });
    const done = jobList[0];
    if (!done?.relativePath) throw new Error("Expected workspace output");
    expect(readFileSync(join(workspace, done.relativePath))).toEqual(clip);
    expect(server.services.artifacts.list({ sessionId: sampleSession.id })).toHaveLength(1);
    expect(
      sessionSnapshot(server.services, sampleSession.id, {}).items.filter(
        (entry) => entry.item.kind === "notice" && entry.item.code === "shared_artifact",
      ),
    ).toHaveLength(1);
    expect(server.services.db.select().from(usageLedger).all()).toMatchObject([
      { connectionId: "video-gemini", reportedCostUsd: 0.25 },
    ]);
    expect(engine.generate).toHaveBeenCalledOnce();
  });
});

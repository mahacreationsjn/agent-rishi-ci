import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BudgetHold,
  type BudgetTarget,
  GenerateVideoRequest,
  type VideoRouting,
} from "@agent-rishi/contracts";
import {
  MediaEngineRegistry,
  type VideoAvailability,
  type VideoEngine,
  type VideoProviderStatus,
} from "@agent-rishi/providers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VideoServiceDeps } from "../src/services/videos/deps";
import { VideoJobStore } from "../src/services/videos/jobs";
import {
  MAX_OPEN_VIDEOS,
  UNKNOWN_VIDEO_USD,
  videoBudgetConnection,
} from "../src/services/videos/spend";
import { VideoService } from "../src/services/videos/video-service";
import { sampleSession } from "./helpers";
import { removeTree } from "./support/remove-tree";

const clip = Buffer.from("0000ftypisom");
const request = GenerateVideoRequest.parse({ requestKey: "intro", prompt: "A cat walks" });
const hold: BudgetHold = {
  budgetId: "b1",
  periodStart: "2026-12-02",
  sessionId: null,
  spentUsd: 2,
  limitUsd: 1,
  reason: "Daily budget",
};
const signalReady = { state: "ready", bytes: clip, costUsd: 0.42 } satisfies VideoProviderStatus;

function adapter(id: string) {
  const state = { ready: true };
  const engine = {
    kind: "video" as const,
    id,
    label: id,
    defaultModel: `${id}-model`,
    capabilities: { requiresApiKey: false },
    detect: vi.fn(
      async (): Promise<VideoAvailability> =>
        state.ready
          ? { available: true, credentialId: `${id}-account` }
          : { available: false, reason: "Unavailable" },
    ),
    supports: vi.fn(() => true),
    generate: vi.fn<VideoEngine["generate"]>(async () => ({
      state: "accepted",
      reference: `${id}-job`,
    })),
    status: vi.fn<VideoEngine["status"]>(async () => signalReady),
  };
  return { engine, state };
}

describe("durable video jobs", () => {
  let dir: string;
  let service: VideoService;
  let deps: VideoServiceDeps;
  let route: VideoRouting;
  let now: number;
  let first: ReturnType<typeof adapter>;
  let second: ReturnType<typeof adapter>;
  let budget: ReturnType<typeof vi.fn<(target: BudgetTarget) => BudgetHold[]>>;
  let refused: Set<string>;
  const staged = new Set<string>();

  async function restart() {
    await service.stop();
    service = new VideoService(deps);
    service.start();
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    dir = mkdtempSync(join(tmpdir(), "rishi-video-"));
    now = Date.parse("2026-12-02T01:00:00Z");
    route = { mode: "auto", connections: ["first", "second"] };
    first = adapter("first");
    second = adapter("second");
    refused = new Set();
    staged.clear();
    budget = vi.fn(() => []);
    deps = {
      file: join(dir, "video-jobs.json"),
      registry: new MediaEngineRegistry<VideoEngine>("video", [first.engine, second.engine]),
      routing: () => route,
      session: () => sampleSession,
      projectAvailable: () => true,
      refusal: (engine) => (refused.has(engine.id) ? "Blocked by profile" : null),
      gate: budget,
      stage: vi.fn((job) => {
        staged.add(job.jobId);
      }),
      staged: (job) => staged.has(job.jobId),
      deliver: vi.fn(async () => {}),
      recordUsage: vi.fn(),
      notify: vi.fn(),
      now: () => now,
    };
    service = new VideoService(deps);
    service.start();
  });

  afterEach(async () => {
    await service.stop();
    vi.useRealTimers();
    removeTree(dir);
  });

  it("returns one intent for concurrent retries, skips unavailable connections, and keeps accepted work pinned", async () => {
    first.state.ready = false;
    const job = service.submit(sampleSession, request, null);
    expect(service.submit(sampleSession, { ...request }, null)).toEqual(job);
    expect(() => service.submit(sampleSession, { ...request, prompt: "Changed" }, null)).toThrow(
      /different input/,
    );
    expect(() => service.status("another-session", job.jobId)).toThrow(/not found/);
    await service.tick();
    expect(service.status(sampleSession.id, job.jobId)).toMatchObject({
      state: "running",
      connection: "second",
    });
    expect(first.engine.generate).not.toHaveBeenCalled();
    expect(second.engine.generate).toHaveBeenCalledOnce();

    route = { mode: "pinned", connections: ["first"] };
    first.state.ready = true;
    budget.mockReturnValue([hold]);
    await restart();
    await service.tick();
    expect(second.engine.status).toHaveBeenCalledWith(
      "second-job",
      "second-account",
      expect.anything(),
    );
    await restart();
    await service.tick();
    expect(service.status(sampleSession.id, job.jobId)).toMatchObject({
      state: "completed",
      connection: "second",
      artifactId: job.jobId,
      relativePath: `generated-videos/${job.jobId}.mp4`,
    });
    await service.tick();
    expect(deps.stage).toHaveBeenCalledOnce();
    expect(deps.deliver).toHaveBeenCalledOnce();
    expect(second.engine.generate).toHaveBeenCalledOnce();
    expect(first.engine.generate).not.toHaveBeenCalled();
  });

  it("holds new work on broad stops, then routes with live profile and connection budgets", async () => {
    budget.mockImplementation((target) => (target.connection === "connection:video" ? [hold] : []));
    const job = service.submit(sampleSession, request, null);
    await service.tick();
    expect(service.status(sampleSession.id, job.jobId)).toMatchObject({
      state: "held",
      heldBy: [hold],
    });
    expect(first.engine.detect).not.toHaveBeenCalled();
    expect(second.engine.generate).not.toHaveBeenCalled();

    refused.add("second");
    budget.mockImplementation((target) =>
      target.connection === videoBudgetConnection("first") ? [hold] : [],
    );
    service.wake(true);
    await service.tick();
    expect(service.status(sampleSession.id, job.jobId).state).toBe("held");
    refused.clear();
    service.wake(true);
    await service.tick();
    expect(service.status(sampleSession.id, job.jobId)).toMatchObject({
      state: "running",
      connection: "second",
    });
  });

  it("honors a pinned connection and rechecks a late budget stop after detection", async () => {
    route = { mode: "pinned", connections: ["first", "second"] };
    first.engine.detect.mockImplementationOnce(async () => {
      budget.mockReturnValue([hold]);
      return { available: true, credentialId: "first-account" };
    });
    const job = service.submit(sampleSession, request, null);
    await service.tick();
    expect(service.status(sampleSession.id, job.jobId).state).toBe("held");
    expect(first.engine.generate).not.toHaveBeenCalled();
    expect(second.engine.detect).not.toHaveBeenCalled();
  });

  it("does not send a submit when a budget stops during adapter credential lookup", async () => {
    const sent = vi.fn();
    first.engine.generate.mockImplementationOnce(async (candidate) => {
      budget.mockReturnValue([hold]);
      candidate.beforeSubmit();
      sent();
      return { state: "accepted", reference: "first-job" };
    });
    const job = service.submit(sampleSession, request, null);
    await service.tick();
    expect(service.status(sampleSession.id, job.jobId)).toMatchObject({
      state: "held",
      heldBy: [hold],
    });
    expect(sent).not.toHaveBeenCalled();
    expect(second.engine.generate).not.toHaveBeenCalled();
  });

  it("keeps uncertain submissions pinned across restart and never sends a second paid request", async () => {
    first.engine.generate.mockRejectedValueOnce(new Error("lost response"));
    const job = service.submit(sampleSession, request, null);
    await service.tick();
    expect(service.status(sampleSession.id, job.jobId)).toMatchObject({
      state: "awaiting_confirmation",
      connection: "first",
    });
    expect(readFileSync(deps.file, "utf8")).toContain("first-account");
    await restart();
    service.wake();
    await service.tick();
    expect(service.status(sampleSession.id, job.jobId).state).toBe("awaiting_confirmation");
    expect(deps.notify).toHaveBeenCalledOnce();
    expect(first.engine.generate).toHaveBeenCalledOnce();
    expect(second.engine.generate).not.toHaveBeenCalled();
  });

  it("reconciles an interrupted outbound claim after startup without resending", async () => {
    const job = service.submit(sampleSession, request, null);
    await service.stop();
    const store = new VideoJobStore(deps.file);
    const queued = store.find(job.jobId);
    if (!queued) throw new Error("Expected a saved intent");
    store.put({
      ...queued,
      state: "submitting",
      connection: "first",
      model: "first-model",
      credentialId: "first-account",
    });
    await restart();
    await service.tick();
    expect(service.status(sampleSession.id, job.jobId)).toMatchObject({
      state: "awaiting_confirmation",
      connection: "first",
    });
    expect(first.engine.generate).not.toHaveBeenCalled();
    expect(second.engine.generate).not.toHaveBeenCalled();
  });

  it("counts the videos being made as spend, but never a job against itself", async () => {
    const seen: number[] = [];
    budget.mockImplementation(() => {
      seen.push([...service.pendingSpend()].length);
      return [];
    });
    service.submit(sampleSession, request, null);
    await service.tick();
    expect(Math.max(...seen)).toBe(0);
    // Its price isn't known, so it counts as an expensive one.
    expect([...service.pendingSpend()]).toEqual([
      expect.objectContaining({ amountUsd: UNKNOWN_VIDEO_USD }),
    ]);

    seen.length = 0;
    service.submit(sampleSession, { ...request, requestKey: "second" }, null);
    await service.tick();
    expect(Math.min(...seen)).toBe(1);

    await restart();
    expect([...service.pendingSpend()]).toHaveLength(2);
    now += 10_000;
    await service.tick();
    await service.tick();
    expect([...service.pendingSpend()]).toHaveLength(0);
  });

  it("refuses more unfinished videos in one session than its limit", () => {
    for (let i = 0; i < MAX_OPEN_VIDEOS; i++) {
      service.submit(sampleSession, { ...request, requestKey: `clip-${i}` }, null);
    }
    expect(() =>
      service.submit(sampleSession, { ...request, requestKey: "one-more" }, null),
    ).toThrow(/unfinished videos/);
    // Asking for one it has again is no new one.
    expect(service.submit(sampleSession, { ...request, requestKey: "clip-0" }, null)).toBeDefined();
  });

  it("pays for no video of a session that was stopped or archived", async () => {
    budget.mockReturnValue([hold]);
    const job = service.submit(sampleSession, request, null);
    await service.tick();
    expect(service.status(sampleSession.id, job.jobId).state).toBe("held");
    deps.session = () => ({ ...sampleSession, role: "agent", status: "stopped" });
    budget.mockReturnValue([]);
    await restart();
    service.wake(true);
    await service.tick();
    expect(service.status(sampleSession.id, job.jobId).state).toBe("cancelled");
    expect(first.engine.generate).not.toHaveBeenCalled();
    expect(second.engine.generate).not.toHaveBeenCalled();
  });

  it("can cancel a held job without dispatching it on release", async () => {
    budget.mockReturnValue([hold]);
    const job = service.submit(sampleSession, request, null);
    await service.tick();
    expect(service.cancel(sampleSession.id, job.jobId).state).toBe("cancelled");
    budget.mockReturnValue([]);
    service.wake();
    await service.tick();
    expect(first.engine.generate).not.toHaveBeenCalled();
  });

  it("stops retrying a delivery that can't succeed after a week, and says where the video is", async () => {
    deps.deliver = vi.fn(async () => {
      throw new Error("The video workspace is unavailable.");
    });
    await restart();
    const { jobId } = service.submit(sampleSession, request, null);
    for (let i = 0; i < 3; i++) await service.tick();
    expect(deps.deliver).toHaveBeenCalled();
    expect(service.status(sampleSession.id, jobId).state).toBe("delivering");

    now += 8 * 24 * 60 * 60_000;
    await service.tick();
    expect(service.status(sampleSession.id, jobId)).toMatchObject({
      state: "failed",
      artifactId: jobId,
      reason: expect.stringContaining("saved in Agent Rishi"),
    });
    const tries = vi.mocked(deps.deliver).mock.calls.length;
    now += 60 * 60_000;
    await service.tick();
    expect(deps.deliver).toHaveBeenCalledTimes(tries);
  });

  it("records what a job used before it ends without a video", async () => {
    const estimate = vi.fn(() => 700);
    deps.registry = new MediaEngineRegistry<VideoEngine>("video", [
      { ...first.engine, estimateOutputTokens: estimate },
    ]);
    const recorded = vi.mocked(deps.recordUsage);
    await restart();
    const run = async (requestKey: string, result: VideoProviderStatus) => {
      first.engine.status.mockResolvedValueOnce(result);
      const { jobId } = service.submit(sampleSession, { ...request, requestKey }, null);
      for (let i = 0; i < 2; i++) {
        await service.tick();
        now += 60_000;
      }
      expect(service.status(sampleSession.id, jobId).state).toBe("failed");
      const [job] = recorded.mock.calls.at(-1) ?? [];
      // Still counted as being made when it is recorded, so no moment misses it.
      expect(job).toMatchObject({ jobId, state: "running" });
      return job?.outputTokens;
    };
    const failed = { state: "failed", reason: "No video" } as const;
    expect(await run("told", { ...failed, outputTokens: 900 })).toBe(900);
    expect(await run("made", { ...failed, produced: true })).toBe(700);
    expect(await run("not-mp4", { state: "ready", bytes: Buffer.from("nonsense") })).toBe(700);
    expect(await run("unknown", failed)).toBeUndefined();
  });
});

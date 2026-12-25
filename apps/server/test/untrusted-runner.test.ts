import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type AgentEvent,
  GitHubPrRef,
  Id,
  LinkFrameDecoder,
  type RunnerEvent,
} from "@agent-rishi/contracts";
import { LOCK_PROOF_PATH, lockProof, provesLock } from "@agent-rishi/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rateLimitWindows, usageLedger } from "../src/db/schema-usage";
import { ingestRunnerEvent } from "../src/events/ingest";
import { fromUntrusted, noteResponse, tooMuch } from "../src/events/untrusted";
import { providerFailure } from "../src/services/factory/provider-failure";
import { UsageLimits } from "../src/services/models/usage-limits";
import { budgetHolds } from "../src/services/usage/budgets";
import { unpricedHold } from "../src/services/usage/unpriced";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

let env: GithubEnv;
let seq: number;
beforeEach(() => {
  env = createGithubEnv();
  seq = 0;
});
afterEach(() => env.close());

const ingest = (event: RunnerEvent, untrusted = true) =>
  ingestRunnerEvent(
    env.db.db,
    env.store,
    "rn-box",
    { type: "event", seq: ++seq, ts: new Date().toISOString(), event } as never,
    { untrusted },
  );
const agent = (sessionId: string, event: object): RunnerEvent =>
  ({ kind: "agent", sessionId, event }) as RunnerEvent;
const usage = (sessionId: string, turnId: string, figures: object) =>
  agent(sessionId, { type: "usage.updated", threadId: "t", turnId, usage: figures } as AgentEvent);
const boxed = () => env.addSession({ status: "running", runnerId: "rn-box", rootThreadId: "t" });

describe("a runner in a sandbox speaks for its own session only", () => {
  it("sets no limit of a provider, and reports no cost beyond what a turn can be", () => {
    const { id } = boxed();
    const rateLimits = [{ id: "5h", status: "limited", resetsAt: "2099-01-01T00:00:00.000Z" }];
    ingest(usage(id, "t1", { inputTokens: 10, costUsd: 5_000, rateLimits }));
    expect(env.db.db.select().from(rateLimitWindows).all()).toEqual([]);
    const [row] = env.db.db.select().from(usageLedger).all();
    expect(row).toMatchObject({ inputTokens: 10, reportedCostUsd: null });
    // Nor does the home runner set one that lasts for years.
    env.repo.update(id, (s) => ({ ...s, runnerId: null }));
    ingest(usage(id, "t1", { inputTokens: 10, rateLimits }), false);
    expect(env.db.db.select().from(rateLimitWindows).all()).toEqual([]);
  });

  it("can't write the server's row of a video", () => {
    const { id } = boxed();
    ingest(usage(id, "video:job-1", { inputTokens: 1 }));
    expect(env.db.db.select().from(usageLedger).all()).toEqual([]);
  });

  it("keeps no other session off a provider that fails there", () => {
    const { id } = boxed();
    const error = { message: "limit", kind: "usage_limit", retryAt: "2099-01-01T00:00:00.000Z" };
    ingest(agent(id, { type: "turn.started", threadId: "t", turnId: "t1" }));
    ingest(agent(id, { type: "turn.failed", threadId: "t", turnId: "t1", error }));
    expect(env.repo.turn(id, "t1")?.error).toMatchObject({ untrustedRunner: true });
    expect(providerFailure(env.repo, { find: () => undefined }, env.repo.get(id))).toBeNull();
    const limits = new UsageLimits({ session: (s) => env.repo.get(s) });
    limits.onEvents(env.events);
    const source = "sign-in:claude";
    expect(limits.limited(source)).toBeNull();
    // A home runner's report counts, but no longer than a plan's window lasts.
    limits.record(source, "2099-01-01T00:00:00.000Z");
    expect((limits.limited(source)?.holdsUntil ?? 0) - Date.now()).toBeLessThan(9 * 86_400_000);
  });

  it("can't make one of Agent Rishi's own cards, whose links open at a click", () => {
    const notice = (code: string) =>
      fromUntrusted(
        agent("s1", {
          type: "item.completed",
          threadId: "t",
          turnId: "t1",
          item: {
            id: "n",
            kind: "notice",
            status: "completed",
            level: "info",
            message: "Hi",
            code,
            data: { notices: [] },
          },
        }),
      ) as unknown as { event: { item: object } };
    expect(notice("orchestration_notices").event.item).toEqual({
      id: "n",
      kind: "notice",
      status: "completed",
      level: "info",
      message: "Hi",
    });
    expect(notice("context_compacted").event.item).toHaveProperty("code", "context_compacted");
    const url = "javascript:alert(1)";
    expect(GitHubPrRef.safeParse({ number: 1, url, state: "open" }).success).toBe(false);
    for (const id of ["__proto__", "constructor"]) expect(Id.safeParse(id).success).toBe(false);
  });

  it("can't say that a person decided something, or change a question the server asked", () => {
    const { id } = boxed();
    const item = (decidedBy: string) =>
      ({
        ...{ id: "a1", kind: "approval_request", status: "completed", requestId: "r1" },
        ...{ approvalKind: "command", title: "x", decision: "allow_once", decidedBy },
      }) as never;
    const completed = agent(id, {
      type: "item.completed",
      threadId: "t",
      turnId: "t1",
      item: item("user"),
    });
    const decided = (e: RunnerEvent) =>
      (e as { event: { item: { decidedBy?: string } } }).event.item.decidedBy;
    expect(decided(fromUntrusted(completed))).toBeUndefined();
    noteResponse(id, "r1");
    expect(decided(fromUntrusted(completed))).toBe("user");
    const question = {
      ...{ id: "q1", kind: "user_question", status: "in_progress", requestId: "q1" },
      ...{ deferred: true, questions: [{ id: "1", question: "Which?" }] },
    };
    env.store.append([
      {
        type: "agent.item.started",
        sessionId: id,
        payload: { type: "item.started", threadId: "t", turnId: "t1", item: question },
      },
    ] as never);
    const answered = { ...question, status: "completed", answers: { 1: ["mine"] } };
    const forged = ingest(
      agent(id, { type: "item.completed", threadId: "t", turnId: "t1", item: answered }),
    );
    expect(forged.refused).toMatch(/question the server asked/);
  });

  it("fills neither a row nor the log without end", () => {
    const setup = {
      kind: "workspace.setup",
      sessionId: "s",
      status: "failed",
      command: "x",
    } as const;
    const long = fromUntrusted({ ...setup, output: "a".repeat(3 << 20) }) as { output: string };
    expect(long.output.length).toBeLessThan(1.1 * 1024 * 1024);
    const event = agent("s", { type: "item.updated", x: "a".repeat(1 << 20) });
    let refused: string | null = null;
    for (let i = 0; i < 300 && !refused; i++) refused = tooMuch("rn-flood", event, 1_000);
    expect(refused).toMatch(/too much/);
    const end = { kind: "session.process", sessionId: "s", state: "exited" } as RunnerEvent;
    expect(tooMuch("rn-flood", end, 1_000)).toBeNull();
    expect(tooMuch("rn-flood", event, 1_000 + 61 * 60_000)).toBeNull();
  });

  it("holds little memory for a line that never ends", () => {
    const decoder = new LinkFrameDecoder({ maxBytes: 1 << 20 });
    const chunk = Buffer.from("1");
    for (let i = 0; i < 100_000; i++) decoder.push(chunk);
    expect((decoder as unknown as { parts: unknown[] }).parts.length).toBeLessThanOrEqual(1_024);
    expect(decoder.push(Buffer.from("\n"))).toHaveLength(1);
  });
});

describe("the runner's lock", () => {
  let server: Server;
  let asked: string[];
  const lock = { token: "t".repeat(32), port: 0 };
  const listen = async (answer: (nonce: string) => string) => {
    asked = [];
    server = createServer((req, res) => {
      asked.push(`${req.url} ${req.headers.authorization ?? ""}`);
      const nonce = new URL(req.url ?? "", "http://x").searchParams.get("nonce") ?? "";
      res.end(answer(nonce));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    lock.port = (server.address() as AddressInfo).port;
  };
  afterEach(() => server?.close());

  it("is believed only when whoever listens there can prove it has the token", async () => {
    await listen((nonce) => lockProof(lock.token, lock.port, nonce));
    expect(await provesLock(lock)).toBe(true);
    server.close();
    await listen(() => '{"ok":true}');
    expect(await provesLock(lock)).toBe(false);
    expect(asked[0]).toContain(LOCK_PROOF_PATH);
    expect(asked.join()).not.toContain(lock.token);
  });
});

describe("budgets that stop work", () => {
  const clock = { today: "2026-12-26", timezone: "UTC", allowances: [], enforced: true } as never;
  const budget = {
    id: "b",
    period: "monthly",
    limitUsd: 10,
    stop: true,
    enabled: true,
    projectId: null,
    role: null,
    connection: null,
  };
  const settings = (patch = {}) =>
    ({ prices: [], budgets: [budget], failClosedUnpriced: false, ...patch }) as never;
  const target = {
    ...{ projectId: null, role: "agent", connection: "sign-in:cursor" },
    ...{ provider: "cursor", model: null, sessionId: null },
  } as never;
  const row = { provider: "cursor", model: "default", costSource: "unpriced" } as never;

  it("hold a CLI's default model once a turn of it couldn't be counted", () => {
    expect(unpricedHold(settings(), target, clock, () => [])).toBeNull();
    expect(unpricedHold(settings(), target, clock, () => [row])?.reason).toMatch(
      /default has no price/,
    );
    expect(
      unpricedHold(settings({ failClosedUnpriced: true }), target, clock, () => []),
    ).not.toBeNull();
    const known = { ...(target as object), provider: "claude" } as never;
    const opus = () => "claude-opus-5-5";
    expect(
      unpricedHold(settings({ failClosedUnpriced: true }), known, clock, () => [], undefined, opus),
    ).toBeNull();
  });

  it("know a premium model by every name", () => {
    const premium = { ...budget, premiumModels: ["claude-opus-5-5"], maxEscalationsPerWindow: 0 };
    const held = (provider: string, model: string) =>
      budgetHolds(
        [premium] as never,
        [],
        { ...(target as object), provider, model } as never,
        clock,
        {
          project: () => "",
          connection: () => "",
        } as never,
      ).length;
    const named = held("claude", "claude-opus-5-5");
    expect(held("claude", "opus")).toBe(named);
    expect(held("claude", "opus[1m]")).toBe(named);
    expect(held("opencode", "anthropic/claude-opus-5-5")).toBe(named);
  });
});

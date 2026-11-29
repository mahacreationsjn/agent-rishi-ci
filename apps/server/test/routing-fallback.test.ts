import {
  type Connection,
  type ErrorInfo,
  PROVIDER_SWITCH_CODE,
  type Project,
  type ProviderInfo,
  type Session,
  Settings,
} from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chooseAgent } from "../src/services/factory/agent-choice";
import type { FactoryContext } from "../src/services/factory/context";
import { RoutingService } from "../src/services/models/routing";
import {
  LIMIT_MARGIN_MS,
  UNKNOWN_LIMIT_MS,
  UsageLimits,
} from "../src/services/models/usage-limits";
import { switchInboxId } from "../src/services/orchestration/role-limit-switch";
import type { SessionRepo } from "../src/services/sessions/repo";
import { type RoleEnv, withRoles } from "./support/role-env";
import { TEST_START } from "./support/test-clock";

/** Routing at a usage limit (`docs/foundation.md` §6, F8b). */

const HOUR = 60 * 60_000;
const RESET_AT = new Date(TEST_START.getTime() + 2 * HOUR).toISOString();
const CON_A = `con_${"a".repeat(32)}`;
const CON_B = `con_${"b".repeat(32)}`;

const limit = (retryAt?: string): ErrorInfo => ({
  message: "You've hit your usage limit.",
  kind: "usage_limit",
  ...(retryAt && { retryAt }),
});

const failed = (sessionId: string, error: ErrorInfo) => ({
  type: "agent.turn.failed",
  sessionId,
  payload: { type: "turn.failed", threadId: "t", turnId: "u", error },
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: TEST_START });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("usage limits by source", () => {
  it("holds a source until its reset and a minute, or an hour when none was given", () => {
    const sessions: Record<string, Pick<Session, "provider" | "connectionId">> = {
      s1: { provider: "opencode", connectionId: CON_A },
      s2: { provider: "claude", connectionId: null },
    };
    const limits = new UsageLimits({ session: (id) => sessions[id] });
    limits.onEvents([
      failed("s1", limit(RESET_AT)),
      failed("s2", limit()),
      failed("s3", limit()),
      failed("s2", { message: "Overloaded", kind: "transient" }),
    ] as never);

    expect(limits.limited(`connection:${CON_A}`)?.until).toBe(RESET_AT);
    // The CLI's own sign-in, and another connection on it, are judged apart.
    expect(limits.limited("sign-in:opencode")).toBeNull();
    expect(limits.limited(`connection:${CON_B}`)).toBeNull();
    expect(limits.limited("sign-in:claude")?.until).toBeNull();

    vi.setSystemTime(TEST_START.getTime() + UNKNOWN_LIMIT_MS);
    expect(limits.limited("sign-in:claude")).toBeNull();
    expect(limits.limited(`connection:${CON_A}`)).not.toBeNull();
    vi.setSystemTime(Date.parse(RESET_AT) + LIMIT_MARGIN_MS);
    expect(limits.limited(`connection:${CON_A}`)).toBeNull();
  });

  it("keeps a known reset over a later report without one, and a just-passed reset's margin", () => {
    const limits = new UsageLimits({ session: () => undefined });
    limits.record("sign-in:claude", RESET_AT);
    limits.record("sign-in:claude", null);
    expect(limits.limited("sign-in:claude")?.until).toBe(RESET_AT);

    const passed = new Date(TEST_START.getTime() - 30_000).toISOString();
    limits.record("sign-in:codex", passed);
    expect(limits.limited("sign-in:codex")?.holdsUntil).toBe(
      TEST_START.getTime() - 30_000 + LIMIT_MARGIN_MS,
    );
  });

  it("a CLI whose own sign-in met a limit isn't ready, as a project default", () => {
    const limits = new UsageLimits({ session: () => undefined });
    limits.record("sign-in:claude", RESET_AT);
    const routing = new RoutingService({
      settings: () => Settings.parse({}),
      providers: () => [{ id: "claude", displayName: "Claude Code" } as unknown as ProviderInfo],
      connected: () => true,
      connections: () => [],
      refusal: () => null,
      limited: (source) => limits.limited(source),
    });
    expect(routing.ready("claude")).toBe(false);
    vi.setSystemTime(Date.parse(RESET_AT) + LIMIT_MARGIN_MS);
    expect(routing.ready("claude")).toBe(true);
  });

  it("routing passes a limited source over, but not another connection on the same CLI", () => {
    const connection = (id: string, name: string) =>
      ({
        id,
        name,
        provider: "sarvam-ai",
        level: "verified",
        models: [{ id: "m", name: null, manual: false, toolCheck: null }],
      }) as unknown as Connection;
    const limits = new UsageLimits({ session: () => undefined });
    limits.record(`connection:${CON_A}`, RESET_AT);
    const routing = new RoutingService({
      settings: () =>
        Settings.parse({
          routing: {
            agent: [
              { source: `connection:${CON_A}`, model: "m" },
              { source: `connection:${CON_B}`, model: "m" },
            ],
          },
        }),
      providers: () => [{ id: "opencode", displayName: "OpenCode" } as unknown as ProviderInfo],
      connected: () => true,
      connections: () => [connection(CON_A, "Work key"), connection(CON_B, "Home key")],
      refusal: () => null,
      limited: (source) => limits.limited(source),
    });
    const routed = routing.route("agent");
    expect(routed?.target.connectionId).toBe(CON_B);
    expect(routed?.route.skipped).toMatchObject([
      { label: "Work key", reason: "usage_limit", until: RESET_AT },
    ]);
  });
});

/** The `provider_switch` notices in a session's chat: reason and message. */
function switchNotices(repo: SessionRepo, session: Session) {
  return repo.rootItems(repo.get(session.id), ["notice"]).flatMap((item) => {
    if (item.kind !== "notice" || item.code !== PROVIDER_SWITCH_CODE) return [];
    return [{ reason: (item.data as { reason: string }).reason, message: item.message }];
  });
}

const BOTH = [
  { id: "claude", readOnly: true },
  { id: "codex", readOnly: true },
];

/** The PM's list: Claude's sign-in, then Codex's. */
const PM_LIST = {
  routing: {
    pm: [
      { source: "sign-in:claude", model: null },
      { source: "sign-in:codex", model: null },
    ],
  },
};

async function routedPmAtLimit(env: RoleEnv, retryAt?: string): Promise<Session> {
  const pm = await env.roles.ensure("pm", "p1");
  env.settle(pm.id);
  await env.sessions.send(
    pm.id,
    { input: { text: "Ship the fix", attachments: [] }, whenBusy: "queue" },
    "user",
  );
  env.failTurn(pm.id, "t1", limit(retryAt));
  await env.limits.idle();
  return pm;
}

describe("a routed role at its usage limit", () => {
  it(
    "moves down its routing list, sends the failed message again, and comes back after the reset",
    withRoles(async (env) => {
      env.providers(BOTH);
      env.setQuietly(PM_LIST);
      const old = await routedPmAtLimit(env, RESET_AT);
      expect(old.provider).toBe("claude");

      const [pm] = env.livePms();
      expect(pm?.id).not.toBe(old.id);
      expect(pm?.provider).toBe("codex");
      expect(env.repo.find(pm?.id as string)?.startMeta?.routing?.skipped).toMatchObject([
        { reason: "usage_limit", until: RESET_AT },
      ]);
      expect(env.queue(pm?.id as string)).toEqual([{ from: "user", text: "Ship the fix" }]);
      const message =
        "Switched from claude sign-in to codex sign-in: claude sign-in hit its usage limit (until 2026-01-15";
      expect(switchNotices(env.repo, old)[0]?.message).toContain(message);
      expect(env.inbox.find(switchInboxId("pm", "p1"))?.title).toBe(
        "PM of app now runs on codex sign-in",
      );

      // Inside the minute after the reset it stays, even once its CLI reports the model it
      // runs (a choice is compared as listed); after it, back up the list.
      env.settle(pm?.id as string);
      env.repo.update(pm?.id as string, (s) => ({ ...s, model: "gpt-5.5" }));
      expect((await env.roles.ensure("pm", "p1")).id).toBe(pm?.id);
      vi.setSystemTime(TEST_START.getTime() + 2 * HOUR + 30_000);
      expect((await env.roles.ensure("pm", "p1")).id).toBe(pm?.id);
      vi.setSystemTime(TEST_START.getTime() + 2 * HOUR + 61_000);
      const back = await env.roles.ensure("pm", "p1");
      expect([back.id === pm?.id, back.provider]).toEqual([false, "claude"]);
      expect(env.inbox.find(switchInboxId("pm", "p1"))?.body).toBe(
        "Switched back from codex sign-in to claude sign-in: claude sign-in's usage limit has reset.",
      );
      // On its list's first choice, with nothing passed over: nothing moves it again.
      env.settle(back.id);
      vi.setSystemTime(TEST_START.getTime() + 9 * HOUR);
      expect((await env.roles.ensure("pm", "p1")).id).toBe(back.id);
    }),
  );

  it(
    "doesn't call a list edited meanwhile a reset: the new first choice waits for the next start",
    withRoles(async (env) => {
      env.providers(BOTH);
      env.setQuietly(PM_LIST);
      await routedPmAtLimit(env, RESET_AT);
      const [pm] = env.livePms();
      env.settle(pm?.id as string);
      env.setQuietly({
        routing: { pm: [{ source: "sign-in:codex", model: "gpt-x" }, ...PM_LIST.routing.pm] },
      });
      expect((await env.roles.ensure("pm", "p1")).id).toBe(pm?.id);
    }),
  );

  it(
    "stays put when no other choice on its list can be used, and says why",
    withRoles(async (env) => {
      env.providers(BOTH);
      env.setQuietly({ routing: { pm: [{ source: "sign-in:claude", model: null }] } });
      const old = await routedPmAtLimit(env, RESET_AT);
      expect(env.livePms().map((s) => [s.id, s.status])).toEqual([[old.id, "failed"]]);
      expect(env.stopped).toEqual([]);
      const [notice] = switchNotices(env.repo, old);
      expect(notice?.reason).toBe("no_fallback");
      expect(notice?.message).toMatch(
        /claude sign-in hit its usage limit .*no other routing choice can take over.*claude sign-in is at its usage limit/,
      );
    }),
  );

  it(
    "leaves a role without a list to the provider fallback, as before",
    withRoles(async (env) => {
      env.providers(BOTH);
      await routedPmAtLimit(env, RESET_AT);
      const [pm] = env.livePms();
      expect(pm?.provider).toBe("codex");
      expect(env.repo.find(pm?.id as string)?.startMeta?.routing).toBeUndefined();
      expect(env.repo.find(pm?.id as string)?.startMeta?.fallback?.home).toBe("claude");
    }),
  );
});

describe("the factory's agents on a routing list", () => {
  const project = { id: "p1", defaultProvider: null } as unknown as Project;
  const ctx = (route: string | null | undefined, blocked: string[] = []) =>
    ({
      sessions: {
        agentRoute: () => route,
        providers: () => ["claude", "codex"].filter((p) => !blocked.includes(p)),
        unavailable: () => blocked.map((provider) => ({ provider, reason: "limit", until: null })),
      },
      settings: { get: () => Settings.parse({}) },
    }) as unknown as FactoryContext;
  const auto = { provider: "auto", model: null };

  it("start on Auto for routing to choose, even when a CLI is backed off", () => {
    expect(chooseAgent(ctx(null, ["claude"]), project, auto, "build")).toEqual(auto);
  });

  it("wait, saying why, when no choice can take them", () => {
    expect(
      chooseAgent(
        ctx("None of the agent's routing choices can be used now."),
        project,
        auto,
        "build",
      ),
    ).toEqual({
      waiting:
        "Waiting: no build routing choice — None of the agent's routing choices can be used now.",
    });
  });

  it("are chosen as before without a list, or when the settings name a provider", () => {
    expect(chooseAgent(ctx(undefined, ["claude"]), project, auto, "build")).toEqual({
      provider: "codex",
      model: null,
    });
    const named = { provider: "claude", model: "opus" };
    expect(chooseAgent(ctx("refused"), project, named, "build")).toEqual(named);
  });
});

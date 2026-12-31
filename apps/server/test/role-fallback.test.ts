import type { ErrorInfo, ProviderInfo, ProviderSwitchData } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import {
  afterLimit,
  LIMIT_RESET_MARGIN_MS,
  limitReset,
  movesRole,
  pickFallback,
  type RoleFallback,
  roleName,
  switchText,
  unusableReason,
} from "../src/services/orchestration/role-fallback";

const NOW = Date.parse("2026-11-10T10:00:00.000Z");
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

const provider = (id: string, readOnly?: boolean): ProviderInfo =>
  ({
    id,
    displayName: id,
    models: [],
    capabilities: readOnly === undefined ? {} : { readOnly },
  }) as unknown as ProviderInfo;

const error = (kind: ErrorInfo["kind"], message = "failed"): ErrorInfo => ({ kind, message });

const switchData = (
  reason: ProviderSwitchData["reason"],
  retryAt: string | null = null,
): ProviderSwitchData => ({
  reason,
  from: "claude",
  to: reason === "no_fallback" ? null : "codex",
  retryAt,
});

describe("role fallback state", () => {
  it("waits for the reset time plus a margin before switching back", () => {
    const fallback: RoleFallback = { home: "claude", until: iso(0), limited: {} };
    expect(limitReset(fallback, NOW)).toBe(false);
    expect(limitReset(fallback, NOW + LIMIT_RESET_MARGIN_MS - 1)).toBe(false);
    expect(limitReset(fallback, NOW + LIMIT_RESET_MARGIN_MS)).toBe(true);
    expect(limitReset(fallback, NOW + LIMIT_RESET_MARGIN_MS + 1)).toBe(true);

    const later: RoleFallback = { ...fallback, until: iso(60_000) };
    expect(limitReset(later, NOW + 60_000 + LIMIT_RESET_MARGIN_MS - 1)).toBe(false);
    expect(limitReset(later, NOW + 60_000 + LIMIT_RESET_MARGIN_MS)).toBe(true);
  });

  it("never says a limit without a usable reset time has reset", () => {
    const fallback: RoleFallback = { home: "claude", until: null, limited: {} };
    expect(limitReset(fallback, NOW)).toBe(false);
    expect(limitReset(fallback, NOW + 1_000_000)).toBe(false);
    expect(limitReset({ ...fallback, until: "not-a-time" }, NOW + 1_000_000)).toBe(false);
  });

  it("records the first limit with the reset time the provider gave", () => {
    const retryAt = iso(30 * 60_000);
    expect(afterLimit(null, "claude", retryAt, NOW)).toEqual({
      home: "claude",
      until: retryAt,
      limited: { claude: retryAt },
    });
  });

  it("skips a provider for an hour when it gives no usable reset time", () => {
    for (const retryAt of [null, "", "not-a-date"]) {
      const state = afterLimit(null, "claude", retryAt, NOW);
      expect(state.home).toBe("claude");
      expect(state.until).toBeNull();
      expect(state.limited).toEqual({ claude: iso(60 * 60_000) });
    }
  });

  it("still skips a provider whose reset time has already passed", () => {
    const state = afterLimit(null, "claude", iso(-1), NOW);
    expect(state.home).toBe("claude");
    expect(state.limited).toEqual({ claude: iso(60 * 60_000) });
  });

  it("keeps the home provider and its reset while a fallback hits its own limit", () => {
    const homeReset = iso(120 * 60_000);
    const earlier: RoleFallback = {
      home: "claude",
      until: homeReset,
      limited: { claude: homeReset },
    };
    const codexReset = iso(45 * 60_000);
    const state = afterLimit(earlier, "codex", codexReset, NOW);
    expect(state).toEqual({
      home: "claude",
      until: homeReset,
      limited: { claude: homeReset, codex: codexReset },
    });
    expect(earlier.limited).toEqual({ claude: homeReset });
  });

  it("drops limits that already reset from the skipped list", () => {
    const earlier: RoleFallback = {
      home: "claude",
      until: iso(10 * 60_000),
      limited: {
        expired: iso(-1),
        atNow: iso(0),
        future: iso(5 * 60_000),
        invalid: "not-a-time",
      },
    };
    const state = afterLimit(earlier, "codex", iso(20 * 60_000), NOW);
    expect(state.limited).toEqual({
      future: iso(5 * 60_000),
      codex: iso(20 * 60_000),
    });
  });
});

describe("picking a fallback provider", () => {
  it("tries preferred providers in order and skips auto or empty slots", () => {
    const providers = ["claude", "codex", "opencode"].map((id) => provider(id, true));
    expect(
      pickFallback({
        preferred: [null, undefined, "auto", "opencode", "claude"],
        providers,
        ready: null,
        limited: {},
        now: NOW,
      }),
    ).toBe("opencode");
  });

  it("uses the Auto order for loaded providers, then the runner's own order", () => {
    const providers = ["custom-b", "gemini", "claude", "custom-a"].map((id) => provider(id, true));
    expect(pickFallback({ preferred: [], providers, ready: null, limited: {}, now: NOW })).toBe(
      "claude",
    );
    expect(
      pickFallback({ preferred: ["missing"], providers, ready: null, limited: {}, now: NOW }),
    ).toBe("claude");
    expect(
      pickFallback({
        preferred: ["missing", "custom-b"],
        providers,
        ready: null,
        limited: {},
        now: NOW,
      }),
    ).toBe("custom-b");

    const rest = ["cursor", "custom-a"].map((id) => provider(id, true));
    expect(
      pickFallback({ preferred: [], providers: rest, ready: null, limited: {}, now: NOW }),
    ).toBe("cursor");
  });

  it("only takes a loaded provider that can run read-only and is ready", () => {
    const providers = [
      provider("claude", false),
      provider("gemini"),
      provider("codex", true),
      provider("opencode", true),
    ];
    expect(
      pickFallback({ preferred: ["claude"], providers, ready: null, limited: {}, now: NOW }),
    ).toBe("codex");
    expect(
      pickFallback({
        preferred: [],
        providers,
        ready: new Set(["opencode"]),
        limited: {},
        now: NOW,
      }),
    ).toBe("opencode");
    expect(
      pickFallback({
        preferred: ["opencode"],
        providers,
        ready: new Set(["codex"]),
        limited: {},
        now: NOW,
      }),
    ).toBe("codex");
    expect(
      pickFallback({ preferred: [], providers, ready: new Set(), limited: {}, now: NOW }),
    ).toBeNull();
  });

  it("passes over providers whose limit has not reset and takes back ones whose limit has", () => {
    const providers = ["claude", "codex", "opencode"].map((id) => provider(id, true));
    expect(
      pickFallback({
        preferred: [],
        providers,
        ready: null,
        limited: { claude: iso(1) },
        now: NOW,
      }),
    ).toBe("codex");
    expect(
      pickFallback({
        preferred: ["claude"],
        providers,
        ready: null,
        limited: { claude: iso(0) },
        now: NOW,
      }),
    ).toBe("claude");
    expect(
      pickFallback({
        preferred: ["claude"],
        providers,
        ready: null,
        limited: { claude: iso(1) },
        now: NOW,
      }),
    ).toBe("codex");
  });

  it("returns null when nothing can take over", () => {
    const providers = [provider("claude", false)];
    expect(
      pickFallback({ preferred: ["codex"], providers, ready: null, limited: {}, now: NOW }),
    ).toBeNull();
    expect(
      pickFallback({ preferred: [], providers: [], ready: null, limited: {}, now: NOW }),
    ).toBeNull();
  });
});

describe("describing a fallback switch", () => {
  it("moves a role on a usage limit or a provider-side failure only", () => {
    for (const kind of ["usage_limit", "auth", "setup", "model_refused"] as const) {
      expect(movesRole(error(kind))).toBe(true);
    }
    for (const kind of ["transient", "context_full", "fatal", undefined] as const) {
      expect(movesRole(error(kind))).toBe(false);
    }
  });

  it("names roles for sentences", () => {
    expect(roleName("orchestrator")).toBe("Orchestrator");
    expect(roleName("pm")).toBe("PM");
  });

  it("has no reason text for a usage limit", () => {
    expect(unusableReason(error("usage_limit", "Limit reached."))).toBeNull();
  });

  it("tidies a provider's refusal into one short sentence", () => {
    expect(unusableReason(error("auth", "  Please   sign in\nagain. "))).toBe(
      "Please sign in again",
    );
    expect(unusableReason(error("setup", "Too old."))).toBe("Too old");
    expect(unusableReason(error("model_refused", "Model unavailable"))).toBe("Model unavailable");
  });

  it("caps a long reason at 300 characters with an ellipsis", () => {
    const reason = unusableReason(error("auth", "x".repeat(301)));
    expect(reason).toBe(`${"x".repeat(299)}…`);
    expect(reason).toHaveLength(300);
    expect(unusableReason(error("auth", "x".repeat(300)))).toBe("x".repeat(300));
  });

  it("explains a switch at a usage limit with the reset time in the user's timezone", () => {
    const names = { from: "Claude", to: "Codex" };
    const retryAt = iso(30 * 60_000);
    expect(switchText(switchData("usage_limit", retryAt), names, "UTC")).toBe(
      "Switched from Claude to Codex: Claude hit its usage limit (until 2026-11-10 10:30).",
    );
    expect(switchText(switchData("usage_limit", retryAt), names, "Asia/Kolkata")).toBe(
      "Switched from Claude to Codex: Claude hit its usage limit (until 2026-11-10 16:00).",
    );
    expect(switchText(switchData("usage_limit"), names, "UTC")).toBe(
      "Switched from Claude to Codex: Claude hit its usage limit.",
    );
  });

  it("says why a provider can't run the role and that the move is until settings change", () => {
    const names = { from: "Claude", to: "Codex" };
    expect(switchText(switchData("unusable"), names, "UTC", "signed out")).toBe(
      "Switched from Claude to Codex: Claude can't run it now (signed out). It stays on Codex until you choose a provider and model for this role in Settings → Providers.",
    );
    expect(switchText(switchData("unusable"), names, "UTC")).toBe(
      "Switched from Claude to Codex: Claude can't run it now (see its chat). It stays on Codex until you choose a provider and model for this role in Settings → Providers.",
    );
  });

  it("explains a switch back after the home provider's limit resets", () => {
    expect(switchText(switchData("limit_reset"), { from: "Codex", to: "Claude" }, "UTC")).toBe(
      "Switched back from Codex to Claude: Claude's usage limit has reset.",
    );
    expect(
      switchText(
        switchData("limit_reset"),
        { from: "Codex", to: "OpenCode", home: "Claude" },
        "UTC",
      ),
    ).toBe("Switched back from Codex to OpenCode: Claude's usage limit has reset.");
  });

  it("says when no other provider can take over, with or without a reason", () => {
    const names = { from: "Claude", to: "Codex" };
    expect(switchText(switchData("no_fallback", iso(30 * 60_000)), names, "UTC")).toBe(
      "Claude hit its usage limit (until 2026-11-10 10:30) and no other provider is ready to take over, so nothing was switched. Sign in to another provider (Settings → Providers), or send your message again once the limit has reset.",
    );
    expect(switchText(switchData("no_fallback"), names, "UTC")).toBe(
      "Claude hit its usage limit and no other provider is ready to take over, so nothing was switched. Sign in to another provider (Settings → Providers), or send your message again once the limit has reset.",
    );
    expect(
      switchText(switchData("no_fallback", iso(30 * 60_000)), names, "UTC", "signed out"),
    ).toBe(
      "Claude can't run it now (signed out) and no other provider is ready to take over, so nothing was switched. Put that right, or choose another provider or model in Settings → Providers, then send your message again.",
    );
  });
});

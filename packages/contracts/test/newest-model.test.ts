import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  canStayOnModel,
  InboxItem,
  InboxModelUpdate,
  isReadableModelList,
  type ModelInfo,
  NEWEST_MODEL_INBOX_PREFIX,
  NewestModelActionRequest,
  newestTarget,
  pmResolveRefusal,
  requiresOfferForCost,
  Settings,
  supportsNewest,
} from "../src";

const m = (over: Partial<ModelInfo> & Pick<ModelInfo, "id">): ModelInfo => ({
  label: over.id,
  efforts: [],
  ...over,
});

describe("newest-model contracts", () => {
  it("parses pre-existing RoleDefaults without followNewest as false", () => {
    const parsed = Settings.parse({
      providers: {
        orchestrator: { provider: "claude", model: "legacy-model", effort: "high" },
        pm: { provider: "codex", model: null, effort: null },
      },
    });
    expect(parsed.providers.orchestrator).toEqual({
      provider: "claude",
      model: "legacy-model",
      effort: "high",
      followNewest: false,
    });
    expect(parsed.providers.pm.followNewest).toBe(false);
    expect(parsed.providers.agent.followNewest).toBe(false);
  });

  it("distinguishes readable model lists from empty or bare default placeholders", () => {
    expect(isReadableModelList([])).toBe(false);
    expect(isReadableModelList([m({ id: "default", isDefault: true })])).toBe(false);
    expect(isReadableModelList([m({ id: "default", resolvedId: "m-1", isDefault: true })])).toBe(
      true,
    );
    expect(isReadableModelList([m({ id: "m-1", isDefault: true })])).toBe(true);
  });

  it("resolves newestTarget only from isDefault or resolvedId", () => {
    expect(newestTarget([], null)).toBeNull();
    expect(newestTarget([m({ id: "default", isDefault: true })], null)).toBeNull();
    expect(newestTarget([m({ id: "m-1" }), m({ id: "m-2" })], null)).toBeNull();
    expect(supportsNewest([m({ id: "m-1" }), m({ id: "m-2" })])).toBe(false);

    const concrete = [m({ id: "m-1" }), m({ id: "m-2", isDefault: true })];
    expect(newestTarget(concrete, null)).toBe("m-2");
    expect(supportsNewest(concrete)).toBe(true);

    const aliased = [
      m({ id: "default", resolvedId: "m-2", isDefault: true }),
      m({ id: "line-a", resolvedId: "m-a-2" }),
    ];
    expect(newestTarget(aliased, null)).toBe("m-2");
    expect(newestTarget(aliased, "line-a")).toBe("m-a-2");
    expect(newestTarget(aliased, "unknown")).toBeNull();
    expect(supportsNewest(aliased, "line-a")).toBe(true);
    expect(supportsNewest(aliased, "unknown")).toBe(false);
  });

  it("checks canStayOnModel for concrete id, alias-only listing, and missing model", () => {
    expect(canStayOnModel([m({ id: "m-1" }), m({ id: "m-2" })], "m-1", "m-2")).toEqual({
      canStay: true,
    });
    const aliasOnly = canStayOnModel([m({ id: "line-a", resolvedId: "m-2" })], "m-1", "m-2");
    expect(aliasOnly.canStay).toBe(false);
    if (!aliasOnly.canStay) {
      expect(aliasOnly.reason).toContain("alias (line-a)");
      expect(aliasOnly.reason).toContain("m-2");
      expect(aliasOnly.reason).toContain("m-1");
    }
    const gone = canStayOnModel([m({ id: "m-2", isDefault: true })], "m-1", "m-2");
    expect(gone.canStay).toBe(false);
    if (!gone.canStay) expect(gone.reason).toContain("no longer lists m-1");
  });

  it("enforces requiresOfferForCost from billing flags and provider-reported cost", () => {
    const free = m({ id: "a", cost: "free" });
    const paid = m({ id: "b", cost: "paid" });
    const unknown = m({ id: "c" });

    expect(requiresOfferForCost(free, free, { apiKeyBilling: true, hasConnection: false })).toBe(
      true,
    );
    expect(requiresOfferForCost(free, free, { apiKeyBilling: false, hasConnection: true })).toBe(
      true,
    );
    expect(requiresOfferForCost(free, paid, { apiKeyBilling: false, hasConnection: false })).toBe(
      true,
    );
    expect(
      requiresOfferForCost(free, unknown, { apiKeyBilling: false, hasConnection: false }),
    ).toBe(true);
    expect(
      requiresOfferForCost(unknown, paid, { apiKeyBilling: false, hasConnection: false }),
    ).toBe(true);
    expect(requiresOfferForCost(free, free, { apiKeyBilling: false, hasConnection: false })).toBe(
      false,
    );
    expect(requiresOfferForCost(paid, paid, { apiKeyBilling: false, hasConnection: false })).toBe(
      false,
    );
    expect(
      requiresOfferForCost(unknown, unknown, { apiKeyBilling: false, hasConnection: false }),
    ).toBe(false);
  });

  it("round-trips InboxModelUpdate, NewestModelActionRequest, and blocks PM dismissal", () => {
    const update = InboxModelUpdate.parse({
      role: "agent",
      provider: "claude",
      targetKey: "local",
      fromModel: "m-1",
      toModel: "m-2",
      mode: "offered",
      reason: "Newer model costs more.",
      source: "api",
      canStay: false,
      cannotStayReason: "Your provider only lists the alias (line-a).",
    });
    expect(InboxModelUpdate.parse(update)).toEqual(update);
    expect(NewestModelActionRequest.parse({ action: "stay" })).toEqual({ action: "stay" });
    expect(NewestModelActionRequest.parse({ action: "switch" })).toEqual({ action: "switch" });

    const item = InboxItem.parse({
      id: `${NEWEST_MODEL_INBOX_PREFIX}agent:claude:local`,
      kind: "message",
      status: "open",
      priority: "high",
      notify: "needs_you",
      title: "Model updated",
      body: "Body",
      projectId: "p1",
      sessionId: null,
      threadId: null,
      itemId: null,
      requestId: null,
      issue: null,
      pr: null,
      automationRunId: null,
      modelUpdate: update,
      createdAt: "2026-12-31T00:00:00.000Z",
      updatedAt: "2026-12-31T00:00:00.000Z",
      resolvedAt: null,
      resolution: null,
    });
    expect(item.modelUpdate).toEqual(update);
    expect(pmResolveRefusal(item, "p1")).not.toBeNull();
  });

  it("contains no hardcoded provider model names in newest-model.ts", () => {
    const src = readFileSync(resolve(import.meta.dirname, "../src/newest-model.ts"), "utf8");
    expect(src).not.toMatch(/\b(claude|opus|sonnet|haiku|gpt-|gemini-|llama|mistral)\b/i);
  });
});

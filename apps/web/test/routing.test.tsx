import type { ModelCatalog, ProviderInfo } from "@agent-rishi/contracts";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { RoutingSettings } from "@/components/settings/routing-settings";
import { createMockClient } from "@/lib/api/mock";
import { buildStartRequest, emptyChoice, resolveDraftChoice } from "@/lib/new-session";
import { describeChoice, moved, routeOptions } from "@/lib/routing";
import { renderWithClient } from "./utils";

const claude = {
  id: "claude",
  displayName: "Claude Code",
  capabilities: { planMode: true, reasoningEffort: true },
  models: [{ id: "opus", label: "Opus", efforts: [], isDefault: true }],
} as unknown as ProviderInfo;
const codex = {
  id: "codex",
  displayName: "Codex",
  capabilities: { planMode: false, reasoningEffort: false },
  models: [{ id: "gpt-x", label: "GPT X", efforts: [] }],
} as unknown as ProviderInfo;

describe("a New session draft under a routing list", () => {
  const defaults = {
    providers: [claude, codex],
    project: undefined,
    agent: { provider: "claude", model: "opus", effort: null },
    defaultAutonomy: "auto" as const,
    routing: [
      { source: "sign-in:gemini" as const, model: null },
      { source: "sign-in:codex" as const, model: "gpt-x" },
    ],
  };

  it("previews the first choice that looks usable, and leaves the choice to the server", () => {
    const resolved = resolveDraftChoice(emptyChoice, defaults);
    expect(resolved).toMatchObject({ routed: true, model: "gpt-x" });
    expect(resolved.provider?.id).toBe("codex");
    const req = buildStartRequest("p1", { text: "Go" }, resolved, "");
    expect(req).not.toHaveProperty("provider");
    expect(req).not.toHaveProperty("model");
    expect(req).not.toHaveProperty("connectionId");
  });

  it("keeps Plan for the server to route on, and shows a previewed connection as itself", () => {
    const con = `con_${"a".repeat(32)}`;
    const opencode = {
      id: "opencode",
      displayName: "OpenCode",
      capabilities: { planMode: false, reasoningEffort: false },
      models: [],
    } as unknown as ProviderInfo;
    const resolved = resolveDraftChoice(
      { ...emptyChoice, planMode: true },
      {
        ...defaults,
        providers: [claude, codex, opencode],
        connections: [
          {
            id: con,
            name: "Sarvam",
            provider: "sarvam-ai",
            level: "verified",
            models: [{ id: "sarvam-105b", name: null, manual: false, toolCheck: null }],
          } as never,
        ],
        routing: [{ source: `connection:${con}` as const, model: "sarvam-105b" }],
      },
    );
    expect(resolved).toMatchObject({
      routed: true,
      planMode: true,
      connection: { id: con, model: "sarvam-105b" },
    });
    const req = buildStartRequest("p1", { text: "Go" }, resolved, "");
    expect(req).toMatchObject({ planMode: true });
    expect(req).not.toHaveProperty("connectionId");
  });

  it("is a choice of its own once a model is picked, or the project has a default", () => {
    const picked = resolveDraftChoice(
      { ...emptyChoice, provider: "claude", model: "opus" },
      defaults,
    );
    expect(picked.routed).toBe(false);
    expect(buildStartRequest("p1", { text: "Go" }, picked, "")).toMatchObject({
      provider: "claude",
      model: "opus",
    });
    const project = {
      defaultProvider: "claude",
      defaultModel: null,
      defaultEffort: null,
      autonomy: null,
    };
    expect(resolveDraftChoice(emptyChoice, { ...defaults, project }).routed).toBe(false);
    expect(resolveDraftChoice(emptyChoice, { ...defaults, routing: [] }).routed).toBe(false);
  });
});

describe("a routing list's edits", () => {
  const catalog = {
    profile: { name: null, label: "Built-in", description: null, error: null },
    warnings: [],
    models: [
      {
        source: "sign-in:claude",
        sourceLabel: "Claude Code sign-in",
        model: "opus",
        name: null,
        capabilities: ["code-agent"],
        origins: {},
        removed: [],
        allowed: ["code-agent"],
      },
      {
        source: `connection:con_${"a".repeat(32)}`,
        sourceLabel: "Sarvam",
        model: "sarvam-105b",
        name: null,
        capabilities: [],
        origins: {},
        removed: [],
        allowed: [],
      },
      {
        source: "media:image:openai",
        sourceLabel: "OpenAI Images",
        model: "gpt-image-2",
        name: null,
        capabilities: ["image"],
        origins: {},
        removed: [],
        allowed: ["image"],
      },
    ],
  } as unknown as ModelCatalog;

  it("offer each CLI's default and models, connections only where they can run", () => {
    expect(routeOptions(catalog, "agent").map((o) => [o.label, o.allowed])).toEqual([
      ["Claude Code sign-in · its default model", true],
      ["Claude Code sign-in · opus", true],
      ["Sarvam · sarvam-105b", false],
    ]);
    expect(routeOptions(catalog, "utility").map((o) => o.label)).toEqual([
      "Claude Code sign-in · its default model",
      "Claude Code sign-in · opus",
    ]);
  });

  it("move within the list, and mark a saved choice that is gone or refused", () => {
    const a = { source: "sign-in:claude" as const, model: "opus" };
    const b = { source: "sign-in:codex" as const, model: null };
    expect(moved([a, b], 1, -1)).toEqual([b, a]);
    expect(moved([a, b], 0, -1)).toEqual([a, b]);
    expect(describeChoice(b, catalog, "agent").note).toBe("gone");
    // A CLI's default the profile refuses is marked, and can't be added.
    const refuse = () => false;
    expect(
      describeChoice({ source: "sign-in:claude", model: null }, catalog, "agent", refuse).note,
    ).toBe("not allowed by the profile");
    expect(routeOptions(catalog, "agent", refuse)[0]?.allowed).toBe(false);
    expect(
      describeChoice(
        { source: `connection:con_${"a".repeat(32)}`, model: "sarvam-105b" },
        catalog,
        "agent",
      ).note,
    ).toBe("not allowed by the profile");
  });
});

/** A slow CI machine may take seconds where a laptop takes milliseconds. */
const SLOW = { timeout: 5_000 };

describe("Settings › Providers › Routing", () => {
  it("adds, moves and removes choices, saved as the role's list", async () => {
    const user = userEvent.setup();
    const client = createMockClient();
    // The saved settings arrive late, as on a slow machine: until then the page shows the
    // empty defaults, and an edit made on them would save over the real list (CI #35, #36).
    const load = client.getSnapshot.bind(client);
    let arrive = () => {};
    const arrived = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    Object.assign(client, {
      getSnapshot: async () => {
        await arrived;
        return load();
      },
    });
    renderWithClient(<RoutingSettings />, client, { withRouter: true });
    const agents = await screen.findByTestId("route-list-agent");
    const add = within(agents).getByLabelText("Add to the Agent sessions routing");
    await waitFor(() => expect(within(add).getAllByRole("option").length).toBeGreaterThan(2));
    await user.selectOptions(add, "Codex sign-in · demo-codex");
    const addButton = within(agents).getByRole("button", { name: "Add" }) as HTMLButtonElement;
    // Picked, but nothing can be added before the saved lists are there.
    expect(addButton.disabled).toBe(true);
    arrive();
    const rows = () => within(agents).queryAllByTestId("route-choice").length;
    // Each step waits for the one before: the list's buttons wait while it saves, and Add is
    // enabled once a choice is picked (a click before that does nothing).
    const addChoice = async (label: string) => {
      const before = rows();
      await user.selectOptions(add, label);
      const button = within(agents).getByRole("button", { name: "Add" }) as HTMLButtonElement;
      await waitFor(() => expect(button.disabled).toBe(false), SLOW);
      await user.click(button);
      await waitFor(() => expect(rows()).toBe(before + 1), SLOW);
    };
    const enabled = async (name: RegExp) => {
      const button = within(agents).getByRole("button", { name }) as HTMLButtonElement;
      await waitFor(() => expect(button.disabled).toBe(false), SLOW);
      return button;
    };
    await addChoice("Codex sign-in · demo-codex");
    await addChoice("Claude Code sign-in · demo-opus");
    await waitFor(async () =>
      expect((await client.getSnapshot()).settings.routing.agent).toEqual([
        { source: "sign-in:codex", model: "demo-codex" },
        { source: "sign-in:claude", model: "demo-opus" },
      ]),
    );
    await user.click(await enabled(/Move Claude Code sign-in · demo-opus up/));
    await waitFor(async () =>
      expect((await client.getSnapshot()).settings.routing.agent[0]).toEqual({
        source: "sign-in:claude",
        model: "demo-opus",
      }),
    );
    await user.click(await enabled(/Remove Codex sign-in · demo-codex/));
    await waitFor(async () =>
      expect((await client.getSnapshot()).settings.routing.agent).toHaveLength(1),
    );
  });
});

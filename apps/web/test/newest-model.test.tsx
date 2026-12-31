import type { InboxItem, ProviderInfo } from "@agent-rishi/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { NewestModelActions } from "@/components/inbox/newest-model-actions";
import { RoleDefaultRow, RoleNewestSetting } from "@/components/settings/role-newest-setting";
import { ClientProvider } from "@/lib/api";
import { createMockClient } from "@/lib/api/mock";
import { snapshotKey } from "@/lib/queries";
import { renderWithClient as renderAppWithClient } from "./utils";

const caps: ProviderInfo["capabilities"] = {
  resume: true,
  steer: true,
  interrupt: true,
  approvals: true,
  userQuestions: true,
  subagents: false,
  rollback: false,
  fork: false,
  images: false,
  planMode: true,
  reasoningEffort: true,
  mcp: true,
  skills: false,
};

function renderWithClient(node: React.ReactNode, providers: ProviderInfo[], followNewest = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const settings = {
    providers: {
      orchestrator: { provider: "auto", model: null, effort: null, followNewest: false },
      pm: { provider: "auto", model: null, effort: null, followNewest: false },
      agent: { provider: "claude", model: null, effort: null, followNewest },
      autoSwitchOnLimit: true,
    },
  };
  qc.setQueryData(snapshotKey, { runner: { providers }, settings });
  const updateSettings = vi.fn(async () => settings);
  const respondNewestModel = vi.fn(async () => ({}) as InboxItem);
  return {
    updateSettings,
    respondNewestModel,
    ...render(
      <QueryClientProvider client={qc}>
        <ClientProvider client={{ updateSettings, respondNewestModel } as never}>
          {node}
        </ClientProvider>
      </QueryClientProvider>,
    ),
  };
}

const baseItem = (modelUpdate: InboxItem["modelUpdate"]): InboxItem => ({
  id: "inbox:newest-model:agent:claude:local",
  kind: "message",
  status: "open",
  priority: "normal",
  notify: "needs_you",
  title: "Model updated",
  body: "Body",
  projectId: null,
  sessionId: null,
  threadId: null,
  itemId: null,
  requestId: null,
  issue: null,
  pr: null,
  automationRunId: null,
  modelUpdate,
  createdAt: "2026-12-31T00:00:00.000Z",
  updatedAt: "2026-12-31T00:00:00.000Z",
  resolvedAt: null,
  resolution: null,
});

describe("Newest model UI", () => {
  it("shows RoleNewestSetting only when provider exposes a concrete default or alias", async () => {
    const bareDefault: ProviderInfo[] = [
      {
        id: "claude",
        displayName: "Claude",
        capabilities: caps,
        models: [{ id: "default", label: "Default", efforts: [], isDefault: true }],
      },
    ];
    const hidden = renderWithClient(
      <RoleNewestSetting agentRole="agent" label="Agent sessions" providers={bareDefault} />,
      bareDefault,
    );
    expect(screen.queryByText("Newest")).toBeNull();
    hidden.unmount();

    const withDefault: ProviderInfo[] = [
      {
        id: "claude",
        displayName: "Claude",
        capabilities: caps,
        models: [{ id: "m-1", label: "Model 1", efforts: [], isDefault: true }],
      },
    ];
    const shown = renderWithClient(
      <RoleNewestSetting agentRole="agent" label="Agent sessions" providers={withDefault} />,
      withDefault,
    );
    expect(screen.getByText("Newest")).toBeTruthy();
    await userEvent.click(
      screen.getByRole("switch", { name: "Follow newest model for Agent sessions" }),
    );
    expect(shown.updateSettings).toHaveBeenCalledWith({
      providers: { agent: { followNewest: true, model: null } },
    });
  });

  it("hides Stay button and shows reason when provider lists only the alias", () => {
    const aliasOnly: ProviderInfo[] = [
      {
        id: "claude",
        displayName: "Claude",
        capabilities: caps,
        models: [
          { id: "line-a", resolvedId: "m-2", label: "Line A", efforts: [], isDefault: true },
        ],
      },
    ];
    renderWithClient(
      <NewestModelActions
        item={baseItem({
          role: "agent",
          provider: "claude",
          targetKey: "local",
          fromModel: "m-1",
          toModel: "m-2",
          mode: "applied",
          reason: "Alias moved",
          source: "sign-in",
          canStay: false,
          cannotStayReason:
            "Your provider only lists the alias (line-a), which now points to m-2, so you can't stay on m-1.",
        })}
        busy={false}
        dismissButton={<button type="button">Dismiss</button>}
      />,
      aliasOnly,
    );
    expect(screen.queryByRole("button", { name: /Stay on/i })).toBeNull();
    expect(screen.getByTestId("cannot-stay-reason").textContent).toContain("alias (line-a)");
  });

  it("shows Switch and Stay buttons for an offered change when the old model is listed", () => {
    const listed: ProviderInfo[] = [
      {
        id: "claude",
        displayName: "Claude",
        capabilities: caps,
        models: [
          { id: "m-1", label: "M1", efforts: [] },
          { id: "m-2", label: "M2", efforts: [], isDefault: true },
        ],
      },
    ];
    renderWithClient(
      <NewestModelActions
        item={baseItem({
          role: "agent",
          provider: "claude",
          targetKey: "local",
          fromModel: "m-1",
          toModel: "m-2",
          mode: "offered",
          reason: "API-key billing",
          source: "api",
          canStay: true,
          cannotStayReason: null,
        })}
        busy={false}
        dismissButton={<button type="button">Dismiss</button>}
      />,
      listed,
    );
    expect(screen.getByRole("button", { name: "Switch to m-2" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stay on m-1" })).toBeTruthy();
  });

  it("turns Newest off when picking a concrete model Newest cannot follow", async () => {
    const listed: ProviderInfo[] = [
      {
        id: "claude",
        displayName: "Claude",
        capabilities: caps,
        models: [
          { id: "m-1", label: "Model One", efforts: [] },
          { id: "m-2", label: "Model Two", efforts: [], isDefault: true },
        ],
      },
    ];
    const mock = createMockClient();
    // The snapshot itself carries the settings: written into the cache after rendering, they
    // were lost when the mock's delayed snapshot arrived later, on a slow machine.
    const loaded = await mock.getSnapshot();
    vi.spyOn(mock, "getSnapshot").mockResolvedValue({
      ...loaded,
      settings: {
        ...loaded.settings,
        providers: {
          ...loaded.settings.providers,
          agent: { provider: "claude", model: null, effort: null, followNewest: true },
        },
      },
    });
    const updateSettings = vi.spyOn(mock, "updateSettings");
    renderAppWithClient(
      <RoleDefaultRow
        agentRole="agent"
        label="Agent sessions"
        help="Default for new coding sessions."
        providers={listed}
      />,
      mock,
    );
    expect(await screen.findByRole("switch", { name: /Follow newest model/i })).toBeTruthy();
    await userEvent.click(await screen.findByRole("button", { name: /Provider and model/i }));
    await userEvent.click(await screen.findByRole("option", { name: /Model One/i }));
    expect(updateSettings).toHaveBeenCalledWith({
      providers: {
        agent: { provider: "claude", model: "m-1", effort: null, followNewest: false },
      },
    });
  });
});

import type { InboxItem } from "@agent-rishi/contracts";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BudgetStopActions } from "@/components/inbox/budget-stop-actions";
import { BudgetsPanel, budgetScope } from "@/components/usage/budgets";
import { mockUsageApi } from "@/components/usage/mock-data";
import { PricesDialog } from "@/components/usage/prices-dialog";
import { createMockClient } from "@/lib/api/mock";
import { renderWithClient } from "./utils";

/** Budgets that stop work (§8, F10b1a): the editor and the Inbox's three answers. */

const SLOW = { timeout: 5_000 };
const original = { ...mockUsageApi };

afterEach(() => {
  Object.assign(mockUsageApi, original);
});

describe("a budget's scope", () => {
  it("names its project, role, connection and runs", () => {
    const names = {
      project: (id: string | null) => (id ? "Shop" : "All projects"),
      connection: () => "Sarvam AI",
    };
    expect(
      budgetScope(
        {
          id: "b",
          projectId: "p1",
          period: "monthly",
          limitUsd: 10,
          warnAtPercent: 80,
          enabled: true,
          role: "pm",
          connection: "connection:c1",
          perRun: true,
          stop: true,
        },
        names,
      ),
    ).toBe("Shop · Project manager · Sarvam AI · each session");
  });
});

describe("the budget editor", () => {
  it("adds a budget with Stop active and lets the owner turn it off", async () => {
    const user = userEvent.setup();
    renderWithClient(<BudgetsPanel />, createMockClient(), { withRouter: true });
    const add = await screen.findByRole("button", { name: /Add budget/ });
    await waitFor(() => expect((add as HTMLButtonElement).disabled).toBe(false), SLOW);
    await user.click(add);
    expect(
      screen.getByRole("switch", { name: "Stop work at the limit" }).getAttribute("aria-checked"),
    ).toBe("true");
    await user.click(screen.getByRole("button", { name: "Save" }));
    const row = await screen.findByTestId("budget-row", undefined, SLOW);
    expect(row.textContent).not.toContain("Stop enforcement is disabled");
    expect(screen.getByText(/With Stop, reaching the limit holds new sessions/)).toBeTruthy();
    const settings = await mockUsageApi.settings();
    expect(settings.enforced).toBe(true);
    expect(settings.settings.budgets.at(-1)).toMatchObject({
      stop: true,
      role: null,
      connection: null,
      perRun: false,
    });
    await user.click(
      within(row).getByRole("switch", { name: /Stop work at the limit: All projects/ }),
    );
    await waitFor(
      async () => expect((await mockUsageApi.settings()).settings.budgets.at(-1)?.stop).toBe(false),
      SLOW,
    );
  });
});

describe("a budget that stopped work, in the Inbox", () => {
  const item = {
    id: "inbox:usage:stop:e1",
    kind: "budget_stop",
    status: "open",
    priority: "high",
    notify: "needs_you",
    title: "Monthly budget reached: All projects spent $12.00 of $10.00",
    body: null,
    projectId: null,
    sessionId: null,
    threadId: null,
    itemId: null,
    requestId: null,
    issue: null,
    pr: null,
    automationRunId: null,
    budget: {
      budgetId: "b1",
      episodeId: "e1",
      period: "2026-11-01",
      timezone: "UTC",
      sessionId: null,
      spentUsd: 12,
      limitUsd: 10,
    },
    createdAt: "2026-11-07T10:00:00.000Z",
    updatedAt: "2026-11-07T10:00:00.000Z",
    resolvedAt: null,
    resolution: null,
  } as InboxItem;

  it("raises the limit only above what is spent, allows the period, or keeps it stopped", async () => {
    const user = userEvent.setup();
    const answer = vi.fn(async () => ({ ...item, status: "resolved" as const }));
    Object.assign(mockUsageApi, { answerBudgetStop: answer });
    renderWithClient(<BudgetStopActions item={item} />, createMockClient());
    await user.click(screen.getByRole("button", { name: "Raise the limit" }));
    const field = screen.getByLabelText("New limit in USD") as HTMLInputElement;
    await user.clear(field);
    await user.type(field, "11");
    expect((screen.getByRole("button", { name: "Raise" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByRole("status").textContent).toContain("$12.00");
    await user.clear(field);
    await user.type(field, "20");
    await user.click(screen.getByRole("button", { name: "Raise" }));
    await waitFor(
      () => expect(answer).toHaveBeenCalledWith(item.id, { decision: "raise", limitUsd: 20 }),
      SLOW,
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Allow this period" }));
    await user.click(screen.getByRole("button", { name: "Keep it stopped" }));
    await waitFor(() => expect(answer).toHaveBeenCalledTimes(3), SLOW);
    expect(answer).toHaveBeenNthCalledWith(2, item.id, { decision: "allow" });
    expect(answer).toHaveBeenNthCalledWith(3, item.id, { decision: "keep" });
  });
});

describe("the prices dialog", () => {
  it("keeps a draft begun before the prices changed elsewhere, and saves it again on purpose", async () => {
    const user = userEvent.setup();
    renderWithClient(<PricesDialog />, createMockClient(), { withRouter: true });
    await user.click(await screen.findByRole("button", { name: /Prices/ }, SLOW));
    const model = (await screen.findByLabelText("Model id")) as HTMLInputElement;
    // The draft is begun only once the prices are read, so it has their revision.
    await waitFor(() => expect(model.disabled).toBe(false), SLOW);
    await user.type(model, "my-model");
    // Another window saves meanwhile.
    const now = await mockUsageApi.settings();
    const { allowances: _a, episodes: _e, ...rest } = now.settings;
    await mockUsageApi.saveSettings({ ...rest, rateLimitWarnPercent: 70 });
    await user.click(screen.getByRole("button", { name: "Save price" }));
    expect((await screen.findByRole("status")).textContent).toContain("changed elsewhere");
    expect((screen.getByLabelText("Model id") as HTMLInputElement).value).toBe("my-model");
    // Save again waits for the prices as they are now.
    const again = screen.getByRole("button", { name: "Save again" }) as HTMLButtonElement;
    await waitFor(() => expect(again.disabled).toBe(false), SLOW);
    await user.click(again);
    await waitFor(
      async () =>
        expect((await mockUsageApi.settings()).settings.prices.map((p) => p.model)).toContain(
          "my-model",
        ),
      SLOW,
    );
    expect((await mockUsageApi.settings()).settings.rateLimitWarnPercent).toBe(70);
  });

  it("saves a draft edited while the prices are read again on the prices as they are now", async () => {
    const user = userEvent.setup();
    renderWithClient(<PricesDialog />, createMockClient(), { withRouter: true });
    await user.click(await screen.findByRole("button", { name: /Prices/ }, SLOW));
    const model = (await screen.findByLabelText("Model id")) as HTMLInputElement;
    await waitFor(() => expect(model.disabled).toBe(false), SLOW);
    await user.type(model, "slow-model");
    const now = await mockUsageApi.settings();
    const { allowances: _a, episodes: _e, ...rest } = now.settings;
    await mockUsageApi.saveSettings({ ...rest, rateLimitWarnPercent: 71 });
    // The prices are read again slowly, and the draft is edited meanwhile.
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = original.settings;
    Object.assign(mockUsageApi, {
      settings: async () => {
        await gate;
        return read();
      },
    });
    await user.click(screen.getByRole("button", { name: "Save price" }));
    expect((await screen.findByRole("status")).textContent).toContain("changed elsewhere");
    const again = screen.getByRole("button", { name: "Save again" }) as HTMLButtonElement;
    expect(again.disabled).toBe(true);
    await user.type(model, "-2");
    release();
    await waitFor(() => expect(again.disabled).toBe(false), SLOW);
    await user.click(again);
    await waitFor(
      async () =>
        expect((await read()).settings.prices.map((p) => p.model)).toContain("slow-model-2"),
      SLOW,
    );
  });

  it("offers to read the prices again when that fails", async () => {
    const user = userEvent.setup();
    renderWithClient(<PricesDialog />, createMockClient(), { withRouter: true });
    await user.click(await screen.findByRole("button", { name: /Prices/ }, SLOW));
    const model = (await screen.findByLabelText("Model id")) as HTMLInputElement;
    await waitFor(() => expect(model.disabled).toBe(false), SLOW);
    await user.type(model, "failed-read");
    const now = await mockUsageApi.settings();
    const { allowances: _a, episodes: _e, ...rest } = now.settings;
    await mockUsageApi.saveSettings({ ...rest, rateLimitWarnPercent: 72 });
    const read = original.settings;
    Object.assign(mockUsageApi, {
      settings: async () => {
        throw new Error("offline");
      },
    });
    await user.click(screen.getByRole("button", { name: "Save price" }));
    const retry = await screen.findByRole("button", { name: "Read prices again" }, SLOW);
    expect((screen.getByRole("button", { name: "Save again" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    Object.assign(mockUsageApi, { settings: read });
    await user.click(retry);
    const again = screen.getByRole("button", { name: "Save again" }) as HTMLButtonElement;
    await waitFor(() => expect(again.disabled).toBe(false), SLOW);
    await user.click(again);
    await waitFor(
      async () =>
        expect((await read()).settings.prices.map((p) => p.model)).toContain("failed-read"),
      SLOW,
    );
  });
});

import type { UsageReport } from "@agent-rishi/contracts";
import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ProviderBillingSummary } from "@/components/usage/provider-billing-summary";
import { renderWithClient } from "./utils";

function makeReport(): UsageReport {
  return {
    query: { from: "2026-12-01", to: "2026-12-13" },
    timezone: "UTC",
    days: [],
    topSessions: [],
    automations: {
      manualCostUsd: 0,
      automationCostUsd: 0,
      factoryCostUsd: 0,
      byAutomation: [],
    },
    totals: {
      costUsd: 4.5,
      estimatedCostUsd: 0.5,
      unpricedTurns: 2,
      inputTokens: 10000,
      outputTokens: 5000,
      cacheReadTokens: 1000,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      turns: 10,
      sessions: 3,
      cacheHitRate: 0.1,
    },
    previousTotals: {
      costUsd: 2.0,
      estimatedCostUsd: 0,
      unpricedTurns: 0,
      inputTokens: 5000,
      outputTokens: 2000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      turns: 5,
      sessions: 2,
      cacheHitRate: null,
    },
    averages: {
      perActiveDayUsd: 1.5,
      activeDays: 3,
      perSessionUsd: 1.5,
      perMergedPrUsd: null,
      mergedPrs: 0,
    },
    billing: {},
    series: {
      provider: [
        {
          key: "opencode",
          label: "OpenCode Zen",
          costUsd: 3.5,
          estimatedCostUsd: 0,
          tokens: 13000,
          turns: 7,
          sessions: 2,
          dailyCostUsd: [],
          dailyTokens: [],
        },
        {
          key: "sarvam-ai",
          label: "SarvamAI",
          costUsd: 1.0,
          estimatedCostUsd: 0.5,
          tokens: 3000,
          turns: 3,
          sessions: 1,
          dailyCostUsd: [],
          dailyTokens: [],
        },
      ],
      connection: [],
      model: [],
      project: [],
      team: [],
      role: [],
      source: [],
    },
  };
}

describe("ProviderBillingSummary", () => {
  it("renders OpenCode Zen USD and separate SarvamAI USD + INR without altering totals", () => {
    renderWithClient(
      <ProviderBillingSummary
        report={makeReport()}
        settings={{ inrPerUsd: 86, failClosedUnpriced: true }}
      />,
    );

    expect(screen.getByTestId("billing-opencode").textContent).toContain("$3.50");
    expect(screen.getByTestId("billing-opencode").textContent).toContain("7 turns");

    const sarvam = screen.getByTestId("billing-sarvam");
    expect(sarvam.textContent).toContain("$1.00");
    expect(sarvam.textContent).toContain("₹86.00");
    expect(sarvam.textContent).toContain("Billed by Sarvam, apart from OpenCode");

    const guard = screen.getByTestId("billing-fail-closed");
    expect(guard.textContent).toContain("Blocked");
    expect(guard.textContent).toContain("2 turns without a price");
  });

  it("shows only what was used, and says when models without a price may run", () => {
    const report = makeReport();
    report.series.provider = [];
    report.totals.unpricedTurns = 1;
    renderWithClient(
      <ProviderBillingSummary
        report={report}
        settings={{ inrPerUsd: 86, failClosedUnpriced: false }}
      />,
    );
    expect(screen.queryByTestId("billing-opencode")).toBeNull();
    expect(screen.queryByTestId("billing-sarvam")).toBeNull();
    const guard = screen.getByTestId("billing-fail-closed");
    expect(guard.textContent).toContain("Allowed");
    expect(guard.textContent).toContain("1 turn without a price");
  });
});

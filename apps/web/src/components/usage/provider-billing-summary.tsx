import type { UsageReport, UsageSettings } from "@agent-rishi/contracts";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import { useUsageSettings } from "./api";
import { money, tokens } from "./format";

function sumProviderSeries(
  report: UsageReport,
  matcher: (key: string, label: string) => boolean,
): { costUsd: number; turns: number; tokenCount: number } {
  let costUsd = 0;
  let turns = 0;
  let tokenCount = 0;
  for (const row of report.series.provider) {
    if (matcher(row.key.toLowerCase(), row.label.toLowerCase())) {
      costUsd += row.costUsd;
      turns += row.turns;
      tokenCount += row.tokens;
    }
  }
  return { costUsd, turns, tokenCount };
}

/**
 * Combined OpenCode Zen + SarvamAI Billing Summary (Track B / F10b2-F10b4):
 * Reads actual usage records without altering billing calculations, keeping OpenCode Zen
 * USD spend and separate SarvamAI BYOK (USD + INR) clearly distinguished.
 */
export function ProviderBillingSummary({
  report,
  settings,
}: {
  report: UsageReport;
  settings?: Pick<UsageSettings, "inrPerUsd" | "failClosedUnpriced">;
}) {
  const settingsQuery = useUsageSettings();
  const effectiveSettings = settings ?? settingsQuery.data?.settings;
  const inrRate = effectiveSettings?.inrPerUsd ?? 85;
  const failClosed = effectiveSettings?.failClosedUnpriced ?? true;

  const opencode = sumProviderSeries(
    report,
    (key, label) => key.includes("opencode") || label.includes("opencode") || label.includes("zen"),
  );
  const sarvam = sumProviderSeries(
    report,
    (key, label) => key.includes("sarvam") || label.includes("sarvam"),
  );
  const sarvamInr = sarvam.costUsd * inrRate;

  return (
    <div data-testid="provider-billing-summary" className="grid grid-cols-1 gap-3 md:grid-cols-3">
      <div
        data-testid="billing-opencode"
        className="rounded-xl border border-border bg-card px-4 py-3"
      >
        <div className="text-2xs text-muted-foreground">OpenCode / Zen Gateway (USD)</div>
        <div className="mt-1 text-lg font-semibold tabular-nums">{money(opencode.costUsd)}</div>
        <div className="mt-0.5 text-2xs text-muted-foreground tabular-nums">
          {opencode.turns} turns · {tokens(opencode.tokenCount)} tokens
        </div>
      </div>

      <div
        data-testid="billing-sarvam"
        className="rounded-xl border border-border bg-card px-4 py-3"
      >
        <div className="text-2xs text-muted-foreground">SarvamAI BYOK (Separate Billing)</div>
        <div className="mt-1 flex items-baseline gap-2">
          <span className="text-lg font-semibold tabular-nums">{money(sarvam.costUsd)}</span>
          <span className="text-xs font-medium text-muted-foreground tabular-nums">
            (₹{sarvamInr.toFixed(2)} @ ₹{inrRate}/USD)
          </span>
        </div>
        <div className="mt-0.5 text-2xs text-muted-foreground tabular-nums">
          {sarvam.turns} turns · Not counted toward Zen limit
        </div>
      </div>

      <div
        data-testid="billing-fail-closed"
        className="rounded-xl border border-border bg-card px-4 py-3"
      >
        <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">
          {failClosed ? (
            <ShieldCheck className="size-3.5 text-emerald-500" />
          ) : (
            <ShieldAlert className="size-3.5 text-amber-500" />
          )}
          <span>Unpriced Model Guard</span>
        </div>
        <div className="mt-1 text-lg font-semibold">
          {failClosed ? "Fail-closed: ON" : "Fail-closed: OFF"}
        </div>
        <div className="mt-0.5 text-2xs text-muted-foreground tabular-nums">
          {report.totals.unpricedTurns} unpriced turns in range
        </div>
      </div>
    </div>
  );
}

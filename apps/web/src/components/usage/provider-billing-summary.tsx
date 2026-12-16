import type { UsageReport, UsageSettings } from "@agent-rishi/contracts";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import type { ReactNode } from "react";
import { plural } from "@/lib/format";
import { cn } from "@/lib/utils";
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
 * What providers that bill separately cost in the range: OpenCode in USD, Sarvam also in rupees.
 * A provider shows only once it was used. Beside them, whether models without a price may run.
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
  const opencode = sumProviderSeries(
    report,
    (key, label) => key.includes("opencode") || label.includes("opencode") || label.includes("zen"),
  );
  const sarvam = sumProviderSeries(
    report,
    (key, label) => key.includes("sarvam") || label.includes("sarvam"),
  );
  if (!effectiveSettings) return null;
  const { inrPerUsd, failClosedUnpriced: blocked } = effectiveSettings;
  const Guard = blocked ? ShieldCheck : ShieldAlert;

  return (
    <div
      data-testid="provider-billing-summary"
      className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-3"
    >
      {opencode.turns > 0 && (
        <Card testId="billing-opencode" label="OpenCode" value={money(opencode.costUsd)}>
          {plural(opencode.turns, "turn")} · {tokens(opencode.tokenCount)} tokens
        </Card>
      )}
      {sarvam.turns > 0 && (
        <Card
          testId="billing-sarvam"
          label="Sarvam"
          value={
            <>
              {money(sarvam.costUsd)}{" "}
              <span className="text-xs font-medium text-muted-foreground">
                (₹{(sarvam.costUsd * inrPerUsd).toFixed(2)} at ₹{inrPerUsd} to the dollar)
              </span>
            </>
          }
        >
          {plural(sarvam.turns, "turn")} · Billed by Sarvam, apart from OpenCode
        </Card>
      )}
      <Card
        testId="billing-fail-closed"
        label={
          <>
            <Guard className={cn("size-3.5", blocked && "text-status-done")} /> Models without a
            price
          </>
        }
        value={blocked ? "Blocked" : "Allowed"}
      >
        {plural(report.totals.unpricedTurns, "turn")} without a price in this range
      </Card>
    </div>
  );
}

function Card({
  testId,
  label,
  value,
  children,
}: {
  testId: string;
  label: ReactNode;
  value: ReactNode;
  children: ReactNode;
}) {
  return (
    <div data-testid={testId} className="rounded-xl border border-border bg-card px-4 py-3">
      <div className="flex items-center gap-1.5 text-2xs text-muted-foreground">{label}</div>
      <div className="mt-1 text-lg font-semibold tabular-nums">{value}</div>
      <div className="mt-0.5 text-2xs text-muted-foreground tabular-nums">{children}</div>
    </div>
  );
}

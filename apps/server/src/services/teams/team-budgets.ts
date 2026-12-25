import {
  type BudgetHold,
  type BudgetTarget,
  type ModelPrice,
  type TeamSession,
  teamRoleLimit,
} from "@agent-rishi/contracts";
import { eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { teamRuns, usageLedger } from "../../db/schema";
import { costOf } from "../usage/prices";
import { hasNoPrice, ranLocally } from "../usage/unpriced";

export function declaredTeamHolds(
  db: Db,
  team: TeamSession,
  settings: {
    prices: ModelPrice[];
    today: string;
    /** What the next turn would run on. */
    target?: BudgetTarget;
    isLocal?: (connectionId: string) => boolean;
  },
): BudgetHold[] {
  const { run } =
    db.select({ run: teamRuns.run }).from(teamRuns).where(eq(teamRuns.id, team.runId)).get() ?? {};
  if (!run || run.definition.id !== team.teamId) return [];
  const role = run.roles.find(({ id }) => id === team.roleId);
  const runLimit = run.runLimitUsd ?? run.definition.budget?.limitUsd;
  const roleLimit = teamRoleLimit(run, team.roleId);
  if (runLimit === undefined && roleLimit === undefined) return [];
  const rows = db.select().from(usageLedger).where(eq(usageLedger.teamRunId, team.runId)).all();
  let total = 0;
  let roleTotal = 0;
  const { target, prices, today, isLocal = () => false } = settings;
  let unpriced = target ? hasNoPrice(target, prices, today, isLocal) : null;
  for (const row of rows) {
    const { costUsd, costSource } = costOf(row, settings.prices);
    const tokens = row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens;
    if (costSource === "unpriced" && tokens > 0 && !ranLocally(row, isLocal)) {
      unpriced ??= row.model;
    }
    total += costUsd;
    if (row.teamRoleId === team.roleId) roleTotal += costUsd;
  }
  const hold = (scope: string, label: string, spentUsd: number, limitUsd?: number): BudgetHold[] =>
    limitUsd !== undefined && spentUsd + 1e-9 >= limitUsd
      ? [
          {
            budgetId: `team-limit:${run.id}:${scope}`,
            periodStart: settings.today,
            sessionId: null,
            spentUsd,
            limitUsd,
            reason: `Declared ${label} limit reached ($${spentUsd.toFixed(2)} of $${limitUsd.toFixed(2)}).`,
          },
        ]
      : [];
  // A limit in USD can't count a model without a price: it would never stop the run.
  if (unpriced) {
    return [
      {
        budgetId: `team-limit:${run.id}:unpriced`,
        periodStart: settings.today,
        sessionId: null,
        spentUsd: total,
        limitUsd: runLimit ?? roleLimit ?? 0,
        reason: `Declared limit can't count ${unpriced}, which has no price. Add its price under Usage › Prices, or choose another model.`,
      },
    ];
  }
  return [
    ...hold("run", "team run", total, runLimit),
    ...hold(`role:${team.roleId}`, `${role?.name ?? team.roleId} role`, roleTotal, roleLimit),
  ];
}

/** `declaredTeamHolds` for a turn that is about to run, with the prices and connections of now. */
export function teamHoldsReader(
  db: Db,
  usage: { settings(): { prices: ModelPrice[] }; today(): string },
  connections: { isLocal(id: string): boolean },
) {
  return (team: TeamSession, target?: BudgetTarget): BudgetHold[] =>
    declaredTeamHolds(db, team, {
      prices: usage.settings().prices,
      today: usage.today(),
      ...(target ? { target } : {}),
      isLocal: (id) => connections.isLocal(id),
    });
}

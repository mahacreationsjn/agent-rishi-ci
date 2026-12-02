import { type BudgetHold, type TeamSession, teamRoleLimit } from "@agent-rishi/contracts";
import { eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { teamRuns, usageLedger } from "../../db/schema";
import { costOf } from "../usage/prices";

export function declaredTeamHolds(
  db: Db,
  team: TeamSession,
  settings: {
    prices: Parameters<typeof costOf>[1];
    today: string;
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
  for (const row of rows) {
    const { costUsd } = costOf(row, settings.prices);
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
  return [
    ...hold("run", "team run", total, runLimit),
    ...hold(`role:${team.roleId}`, `${role?.name ?? team.roleId} role`, roleTotal, roleLimit),
  ];
}

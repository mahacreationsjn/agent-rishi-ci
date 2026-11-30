import type { BudgetStopAnswer, InboxItem } from "@agent-rishi/contracts";
import { useState } from "react";
import { toast } from "sonner";
import { NumberField } from "@/components/common/number-field";
import { Button } from "@/components/ui/button";
import { useAnswerBudgetStop } from "@/components/usage/api";
import { money } from "@/components/usage/format";

const DONE: Record<BudgetStopAnswer["decision"], string> = {
  raise: "Limit raised",
  allow: "Allowed for the rest of this period",
  keep: "Kept stopped until the next period",
};

/**
 * A budget that stopped work (§8, F10b): raise its limit above what is spent, allow the rest of
 * this period, or keep it stopped. A stale answer (the period ended, the budget changed) is
 * refused by the server and said so.
 */
export function BudgetStopActions({ item }: { item: InboxItem }) {
  const answer = useAnswerBudgetStop();
  const spent = item.budget?.spentUsd ?? 0;
  const [raising, setRaising] = useState(false);
  const [limit, setLimit] = useState(() =>
    Math.ceil(Math.max(spent, item.budget?.limitUsd ?? 0) * 1.5),
  );
  const send = (a: BudgetStopAnswer) =>
    answer.mutate(
      { itemId: item.id, answer: a },
      {
        onSuccess: () => toast.success(DONE[a.decision]),
        onError: (e) => toast.error("Couldn't answer", { description: e.message }),
      },
    );
  const busy = answer.isPending;
  const tooLow = !(limit > spent);

  if (raising) {
    return (
      <div className="flex flex-wrap items-center gap-2" data-testid="budget-raise">
        <NumberField
          aria-label="New limit in USD"
          aria-describedby={tooLow ? `budget-raise-${item.id}` : undefined}
          decimal
          min={0}
          className="h-7 w-28"
          value={limit}
          onChange={setLimit}
        />
        <Button
          size="sm"
          onClick={() => send({ decision: "raise", limitUsd: limit })}
          disabled={busy || tooLow}
        >
          Raise
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setRaising(false)} disabled={busy}>
          Cancel
        </Button>
        {tooLow && (
          <span
            id={`budget-raise-${item.id}`}
            role="status"
            className="text-2xs text-status-failed"
          >
            Above {money(spent)}, what is spent now
          </span>
        )}
      </div>
    );
  }
  return (
    <>
      <Button size="sm" onClick={() => setRaising(true)} disabled={busy}>
        Raise the limit
      </Button>
      <Button
        size="sm"
        variant="outline"
        onClick={() => send({ decision: "allow" })}
        disabled={busy}
      >
        Allow this period
      </Button>
      <Button
        size="sm"
        variant="ghost"
        className="text-muted-foreground"
        onClick={() => send({ decision: "keep" })}
        disabled={busy}
      >
        Keep it stopped
      </Button>
    </>
  );
}

import {
  type InboxItem,
  type PlanningApprovalAction,
  type PlanningApprovalDecision,
  type PlanningRun,
  planningApprovalInboxId,
  planningApprovalRevisionKey,
} from "@agent-rishi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useClient } from "@/lib/api";

export function PlanningApprovalActions({ item }: { item: InboxItem }) {
  const client = useClient();
  const runId = item.id.slice(planningApprovalInboxId("").length);
  const run = useQuery({
    queryKey: ["planning", "run", runId, item.requestId],
    queryFn: () => client.planning.get(runId),
  });
  if (run.isError)
    return (
      <p role="status" className="text-xs text-muted-foreground">
        {run.error.message}
      </p>
    );
  if (!run.data) return <p className="text-xs text-muted-foreground">Loading approval…</p>;
  return <ApprovalForm key={item.requestId} run={run.data} revision={item.requestId} />;
}

function ApprovalForm({ run, revision }: { run: PlanningRun; revision: string | null }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const id = useId();
  const estimate = run.reports.findLast((entry) => entry.kind === "estimate")?.report;
  const [action, setAction] = useState<PlanningApprovalAction | null>(null);
  const [amount, setAmount] = useState("");
  const [comment, setComment] = useState("");
  const save = useMutation({
    mutationFn: (decision: PlanningApprovalDecision) => client.planning.approve(run.id, decision),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["planning"] });
      toast.success("Planning decision recorded");
    },
    onError: (error) => toast.error("Couldn't record the decision", { description: error.message }),
  });
  if (
    !estimate ||
    run.status !== "awaiting_approval" ||
    revision !== planningApprovalRevisionKey(estimate.planVersion, estimate.estimateVersion)
  ) {
    return (
      <p role="status" className="text-xs text-muted-foreground">
        This approval has been superseded.
      </p>
    );
  }
  const choices = [
    ["approve", "Approve"],
    ["revise_plan", "Revise plan"],
    ["reduce_budget", "Reduce budget"],
    ["cancel", "Cancel run"],
  ] as const;
  const choose = (next: PlanningApprovalAction) => {
    setAmount(next === "approve" ? String(estimate.requestedCapUsd) : "");
    setAction(next);
  };
  if (!action)
    return choices.map(([id, label]) => (
      <Button
        key={id}
        size="sm"
        variant={id === "approve" ? "default" : "outline"}
        onClick={() => choose(id)}
      >
        {label}
      </Button>
    ));
  const numeric = amount.trim() ? Number(amount) : undefined;
  const invalid =
    numeric !== undefined &&
    (!Number.isFinite(numeric) ||
      numeric < 0 ||
      numeric > estimate.requestedCapUsd ||
      (action === "reduce_budget" && numeric >= estimate.requestedCapUsd));
  const canApprove = numeric !== undefined && numeric >= estimate.estimatedRangeUsd.high;
  return (
    <form
      className="flex w-full flex-wrap items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (invalid || (action === "approve" && !canApprove)) return;
        const versions = {
          planVersion: estimate.planVersion,
          estimateVersion: estimate.estimateVersion,
          ...(comment.trim() ? { comment: comment.trim() } : {}),
        };
        if (action === "approve" && numeric !== undefined)
          save.mutate({ ...versions, action, approvedCapUsd: numeric });
        else if (action === "cancel") save.mutate({ ...versions, action });
        else if (action !== "approve")
          save.mutate({ ...versions, action, targetBudgetUsd: numeric });
      }}
    >
      {action !== "cancel" && (
        <label htmlFor={`${id}-amount`} className="space-y-1 text-xs">
          <span>
            {action === "approve" ? "Cap on the estimate (USD)" : "Budget target (USD, optional)"}
          </span>
          <Input
            id={`${id}-amount`}
            className="h-8 w-40"
            type="number"
            min={0}
            step="any"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
          />
        </label>
      )}
      <label htmlFor={`${id}-comment`} className="space-y-1 text-xs">
        <span>Comment (optional)</span>
        <Input
          id={`${id}-comment`}
          className="h-8"
          value={comment}
          onChange={(event) => setComment(event.target.value)}
        />
      </label>
      <Button
        size="sm"
        type="submit"
        disabled={save.isPending || invalid || (action === "approve" && !canApprove)}
      >
        {choices.find(([id]) => id === action)?.[1]}
      </Button>
      <Button
        size="sm"
        type="button"
        variant="ghost"
        disabled={save.isPending}
        onClick={() => setAction(null)}
      >
        Back
      </Button>
    </form>
  );
}

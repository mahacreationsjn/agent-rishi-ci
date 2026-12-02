import { type InboxItem, type TeamGateDecision, teamApprovalInboxId } from "@agent-rishi/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useClient } from "@/lib/api";

export function TeamApprovalActions({ item }: { item: InboxItem }) {
  const client = useClient();
  const cache = useQueryClient();
  const runId = item.id.slice(teamApprovalInboxId("").length);
  const decision = useMutation({
    mutationFn: (input: TeamGateDecision) => client.teams.decide(runId, input),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: ["team-runs", item.projectId] });
      toast.success("Team decision recorded");
    },
    onError: (error) => toast.error("Couldn't record the decision", { description: error.message }),
  });
  const gateId = item.requestId;
  if (!gateId) return null;
  return (
    <>
      <Button
        size="sm"
        disabled={decision.isPending}
        onClick={() => decision.mutate({ gateId, action: "approve" })}
      >
        Approve
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={decision.isPending}
        onClick={() => decision.mutate({ gateId, action: "cancel" })}
      >
        Cancel run
      </Button>
    </>
  );
}

import type { InboxItem, IntegrationApprovalDecision } from "@agent-rishi/contracts";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useClient } from "@/lib/api";

export function IntegrationApprovalActions({ item }: { item: InboxItem }) {
  const client = useClient();
  const answer = useMutation({
    mutationFn: (decision: IntegrationApprovalDecision["decision"]) => {
      if (!item.requestId) throw new Error("This approval is missing its request ID");
      return client.resolveInbox(item.id, {
        status: "resolved",
        integrationApproval: { requestId: item.requestId, decision },
      });
    },
    onError: (error) =>
      toast.error("Couldn't answer this approval", { description: error.message }),
  });
  if (!item.requestId || item.integration?.outcome !== "pending") return null;
  return (
    <>
      <Button size="sm" disabled={answer.isPending} onClick={() => answer.mutate("allow_once")}>
        Allow once
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={answer.isPending}
        onClick={() => answer.mutate("deny")}
      >
        Deny
      </Button>
    </>
  );
}

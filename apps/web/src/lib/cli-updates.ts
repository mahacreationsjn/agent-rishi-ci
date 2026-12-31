import type { CliUpdatesStatus, ProviderCliUpdateResult } from "@agent-rishi/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useClient } from "./api";
import { setupKey, snapshotKey } from "./queries";

export const cliUpdatesKey = ["cli-updates"] as const;

export function useCliUpdates() {
  const client = useClient();
  return useQuery<CliUpdatesStatus>({
    queryKey: cliUpdatesKey,
    queryFn: () => client.cliUpdates.status(),
    staleTime: 60_000,
  });
}

export function useCliUpdateActions() {
  const client = useClient();
  const queryClient = useQueryClient();

  const checkNow = useMutation({
    mutationFn: () => client.cliUpdates.check(),
    onSuccess: (status) => {
      queryClient.setQueryData(cliUpdatesKey, status);
    },
    onError: (e: Error) => {
      toast.error("Couldn't check CLI versions", { description: e.message });
    },
  });

  const updateOne = useMutation({
    mutationFn: (providerId: string) => client.cliUpdates.update(providerId),
    onSuccess: (result: ProviderCliUpdateResult) => {
      void queryClient.invalidateQueries({ queryKey: cliUpdatesKey });
      void queryClient.invalidateQueries({ queryKey: snapshotKey });
      void queryClient.invalidateQueries({ queryKey: setupKey });
      if (result.outcome === "updated") {
        toast.success(result.message);
      } else if (result.outcome === "unverified") {
        toast.warning(result.message);
      } else if (result.outcome === "rolled_back" || result.outcome === "failed") {
        toast.error(result.message);
      } else if (result.outcome === "busy" || result.outcome === "external") {
        toast.info(result.message);
      }
    },
    onError: (e: Error) => {
      toast.error("Couldn't update CLI", { description: e.message });
    },
  });

  return { checkNow, updateOne };
}

import type { AutomationTestRunResponse } from "@agent-rishi/contracts";
import { useMutation } from "@tanstack/react-query";
import { FlaskConical } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { useClient } from "@/lib/api";

/**
 * Dry-run simulation card for an automation (§10): runs routing, policy, permissions, and
 * budget checks against a sample trigger without model calls, GitHub writes, or external messages.
 */
export function TestRunCard({
  automationId,
  projectId,
}: {
  automationId: string;
  projectId: string;
}) {
  const client = useClient();
  const [result, setResult] = useState<AutomationTestRunResponse | null>(null);
  const simulate = useMutation({
    mutationFn: () => client.automations.testRun(automationId, { projectId }),
    onSuccess: (res) => setResult(res),
  });

  return (
    <div className="rounded-xl border border-border bg-surface p-3.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="font-medium text-foreground">Test run (dry-run)</p>
          <p className="text-2xs text-muted-foreground">
            Simulates routing, policy, permissions &amp; budget with zero side effects.
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={() => simulate.mutate()}
          disabled={simulate.isPending}
        >
          <FlaskConical /> {simulate.isPending ? "Simulating…" : "Test run"}
        </Button>
      </div>
      {simulate.error && <p className="mt-2 text-2xs text-destructive">{simulate.error.message}</p>}
      {result && (
        <div className="mt-3 space-y-1.5 border-t border-border pt-2.5 text-2xs">
          <div className="flex justify-between">
            <span className="text-muted-foreground">Outcome</span>
            <span className="font-mono font-medium text-foreground">{result.outcome}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Role</span>
            <span className="font-mono text-foreground">{result.role}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Connection</span>
            <span className="font-mono text-foreground">{result.connection?.name ?? "none"}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Model</span>
            <span className="font-mono text-foreground">
              {result.model
                ? `${result.model.provider} (${result.model.model ?? "default"})`
                : "none"}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Permissions</span>
            <span className="font-mono text-foreground">
              {result.permissions.autonomy ?? "default"}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Budget</span>
            <span className="font-mono text-foreground">
              {result.budget.held ? `Held (${result.budget.holds.length})` : "Clear"}
            </span>
          </div>
          {result.issues.length > 0 && (
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-destructive">
              {result.issues.map((issue) => (
                <li key={issue}>{issue}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

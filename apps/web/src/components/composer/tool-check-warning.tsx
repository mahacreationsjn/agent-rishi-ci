import type { ConnectionModel } from "@agent-rishi/contracts";
import { AlertTriangle } from "lucide-react";
import { toolCheckWarning } from "@/lib/model-tool-check";

/**
 * Beside a connection's model picker: the warning for a model that didn't pass the tool-call
 * check (`docs/foundation.md` §4.2). It can still be picked; this says what that risks.
 */
export function ToolCheckWarning({ model }: { model: ConnectionModel | undefined }) {
  const warning = toolCheckWarning(model);
  if (!warning) return null;
  return (
    <span
      role="status"
      title={warning}
      className="inline-flex max-w-72 items-center gap-1 px-1 text-xs text-status-waiting"
      data-testid="tool-check-warning"
    >
      <AlertTriangle className="size-3.5 shrink-0" />
      <span className="truncate">Didn't pass the tool-call check</span>
    </span>
  );
}

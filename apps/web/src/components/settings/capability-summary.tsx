import type { RuntimeSandboxCapability } from "@agent-rishi/contracts";
import {
  FILESYSTEM_LABELS,
  NETWORK_LABELS,
  NOT_CHECKED,
  PROCESS_LABELS,
} from "@/components/project/isolation-labels";

/** What an execution target isolates, as badges. */
export function CapabilitySummary({ cap }: { cap: RuntimeSandboxCapability | null }) {
  const fs = cap ? FILESYSTEM_LABELS[cap.isolationLevel] : NOT_CHECKED;
  const net = cap?.network ? NETWORK_LABELS[cap.network.mode] : NOT_CHECKED;
  const proc = cap?.process ? PROCESS_LABELS[cap.process.level] : NOT_CHECKED;
  return (
    <div className="mt-2 flex flex-wrap gap-1.5 text-[11px]" data-testid="target-capability-badges">
      <span className="rounded border border-border bg-muted/40 px-2 py-0.5">
        Filesystem: <span className="text-muted-foreground">{fs}</span>
      </span>
      <span className="rounded border border-border bg-muted/40 px-2 py-0.5">
        Network: <span className="text-muted-foreground">{net}</span>
      </span>
      <span className="rounded border border-border bg-muted/40 px-2 py-0.5">
        Process: <span className="text-muted-foreground">{proc}</span>
      </span>
    </div>
  );
}

import { useQuery } from "@tanstack/react-query";
import { Clock } from "lucide-react";
import { SectionLabel } from "@/components/common/bits";
import { useClient } from "@/lib/api";

/**
 * Single "Why is this waiting?" view showing each paused run's last completed step,
 * current blocker, what clears it, and grouped outage counts.
 */
export function WaitingPanel({ projectId }: { projectId?: string }) {
  const client = useClient();
  const { data } = useQuery({
    queryKey: ["waiting", projectId ?? "all"],
    queryFn: () => client.getWaiting(projectId),
    refetchInterval: 10_000,
  });

  if (!data || data.items.length === 0) return null;

  return (
    <section className="mb-8">
      <div className="mb-3 flex items-center justify-between gap-2">
        <SectionLabel className="flex items-center gap-1.5">
          <Clock className="size-3.5" />
          Why is this waiting? · {data.items.length}
        </SectionLabel>
        <span className="text-2xs text-muted-foreground">
          {data.actionRequiredCount} needs your decision · {data.autoResumeCount} auto-resumes
        </span>
      </div>
      <div className="space-y-2.5">
        {data.items.map((item) => (
          <div
            key={item.id}
            className="rounded-xl border border-border bg-surface px-4 py-3 text-xs"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">{item.title}</span>
              <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                {item.actionRequired ? "Action needed" : "Auto-resumes"}
              </span>
            </div>
            <dl className="mt-2 grid gap-1 text-2xs sm:grid-cols-3">
              <div>
                <dt className="text-muted-foreground">Last completed</dt>
                <dd className="text-foreground">{item.lastCompletedStep}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Blocker</dt>
                <dd className="text-foreground">{item.blocker}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Cleared by</dt>
                <dd className="text-foreground">{item.clearedBy}</dd>
              </div>
            </dl>
          </div>
        ))}
      </div>
    </section>
  );
}

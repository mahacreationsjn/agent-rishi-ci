import type { Session } from "@agent-rishi/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Loader2, Undo2 } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useClient } from "@/lib/api";
import { plural } from "@/lib/format";
import { useProject, useSnapshotData } from "@/lib/queries";
import { rollbackBlocked, rollbackSupported } from "@/lib/session-availability";
import type { TimelineRow } from "@/lib/transcript/timeline";
import { cn } from "@/lib/utils";
import { TurnAction } from "./turn-action";

/**
 * "Roll back to here" on an earlier turn's footer (§9): the session's conversation and files go
 * back to the end of that turn, after a confirmation that says what stays.
 */
export function RollBackToHere({ session, turnId }: { session: Session; turnId: string }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const provider = useSnapshotData(
    (s) => s.runner.providers.find((p) => p.id === session.provider),
    undefined,
  );
  const project = useProject(session.projectId);
  const rollback = useMutation({
    mutationFn: () => client.rollbackSession(session.id, turnId),
    onSuccess: ({ turns, files }) => {
      setOpen(false);
      // The new checkpoints refreshed it; its turns are marked only now.
      void queryClient.invalidateQueries({ queryKey: ["diff", session.id] });
      toast.success(`Rolled back ${plural(turns, "turn")}`, {
        description:
          files > 0
            ? `${plural(files, "file")} put back. The transcript keeps everything.`
            : "No files had changed. The transcript keeps everything.",
      });
    },
    onError: (e) => toast.error("Couldn't roll back", { description: e.message }),
  });
  if (!rollbackSupported(session, provider)) return null;
  return (
    <>
      <TurnAction
        icon={Undo2}
        label="Roll back to here"
        hint="Take this session's conversation and files back to the end of this turn"
        blocked={rollbackBlocked(session, project)}
        onPress={() => setOpen(true)}
        blockedKey={`rollback-blocked:${session.id}`}
      />
      <AlertDialog open={open} onOpenChange={(next) => !rollback.isPending && setOpen(next)}>
        <AlertDialogContent data-testid="rollback-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Roll back to the end of this turn?</AlertDialogTitle>
            <AlertDialogDescription>
              The agent forgets the turns after it, and the files in this session's worktree go back
              to how they were then. That undoes your own edits since, too. Agent Rishi keeps a
              snapshot of the code as it is now, and the turns stay in the transcript, where you can
              still fork from them.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <p className="text-xs text-muted-foreground">
            Commits, the branch, anything already pushed and files git ignores are left alone.
          </p>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={rollback.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={rollback.isPending}
              onClick={(e) => {
                // Stays open until it is done: putting the files back can take a moment.
                e.preventDefault();
                rollback.mutate();
              }}
            >
              {rollback.isPending && <Loader2 className="animate-spin" aria-hidden />}
              {rollback.isPending ? "Rolling back…" : "Roll back"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** The turns a rollback took out, folded into one line; opening it shows them, dimmed. */
export function RolledBackRow({
  row,
  onToggle,
}: {
  row: Extract<TimelineRow, { type: "rolled-back" }>;
  onToggle: (key: string) => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={row.open}
      onClick={() => onToggle(row.key)}
      className="flex w-full items-center gap-3 py-1 text-3xs text-subtle-foreground hover:text-foreground"
    >
      <span className="h-px flex-1 bg-border/70" />
      <span className="flex items-center gap-1">
        <Undo2 className="size-3" /> {plural(row.turns, "turn")} rolled back
        <ChevronRight className={cn("size-3 transition-transform", row.open && "rotate-90")} />
      </span>
      <span className="h-px flex-1 bg-border/70" />
    </button>
  );
}

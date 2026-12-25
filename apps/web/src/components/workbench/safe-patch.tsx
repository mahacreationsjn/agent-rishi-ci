import { PatchDiff } from "@pierre/diffs/react";
import type { ReactNode } from "react";
import { UnseenNote } from "@/components/common/unseen-note";
import { ErrorBoundary } from "@/components/error-boundary";

/** One file's diff; one that can't be drawn says so, in its own place, and the others stay. */
export function SafePatch<Annotation>({
  path,
  actions,
  ...props
}: Parameters<typeof PatchDiff<Annotation>>[0] & { path: string; actions: ReactNode }) {
  const note = (
    <div className="flex items-center gap-2 py-1.5 pr-1.5 pl-3" data-testid="patch-unavailable">
      <span className="min-w-0 flex-1 text-xs break-all text-status-waiting">
        <code className="font-mono">{path}</code> changed, but its diff can't be shown here. Look at
        the file itself.
      </span>
      {actions}
    </div>
  );
  if (!props.patch) return note;
  return (
    <ErrorBoundary key={props.patch} fallback={note}>
      <UnseenNote text={props.patch} />
      <PatchDiff {...props} />
    </ErrorBoundary>
  );
}

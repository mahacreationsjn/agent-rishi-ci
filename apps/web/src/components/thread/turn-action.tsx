import type { LucideIcon } from "lucide-react";
import { useId } from "react";
import { toast } from "sonner";

/**
 * An action on a finished turn's footer. While it can't run, pressing it (click, tap, Enter or
 * Space) says why in a toast, and the reason is its description for assistive tech: a `title`
 * tooltip shows neither on touch nor on keyboard focus.
 */
export function TurnAction({
  icon: Icon,
  label,
  hint,
  blocked,
  onPress,
  blockedKey,
}: {
  icon: LucideIcon;
  label: string;
  hint: string;
  blocked: string | null;
  onPress: () => void;
  /** Groups the toasts that say why; null when the reason is already on screen. */
  blockedKey: string | null;
}) {
  const reasonId = useId();
  return (
    <>
      <button
        type="button"
        aria-disabled={blocked !== null}
        aria-describedby={blocked ? reasonId : undefined}
        title={blocked ?? hint}
        onClick={() => {
          if (blocked === null) onPress();
          else if (blockedKey) toast(blocked, { id: blockedKey });
        }}
        className="flex shrink-0 items-center gap-1 whitespace-nowrap text-muted-foreground hover:text-foreground aria-disabled:cursor-not-allowed aria-disabled:hover:text-muted-foreground"
      >
        <Icon className="size-3" /> {label}
      </button>
      {blocked && (
        <span id={reasonId} className="sr-only">
          {blocked}
        </span>
      )}
    </>
  );
}

import { cn } from "@/lib/utils";

/**
 * The Agent Rishi mark: the robot head from docs/brand/agent-rishi.png, rendered to
 * public/logo.png (with the favicon and app icons) by scripts/make-icons.py.
 */
export function Logo({ className }: { className?: string }) {
  return (
    <img
      src="/logo.png"
      alt=""
      aria-hidden="true"
      draggable={false}
      className={cn(
        // The head is white: on light it needs an outline to be seen.
        "shrink-0 object-contain drop-shadow-[0_0_1px_oklch(0.21_0.012_262/0.8)] dark:drop-shadow-none",
        className,
      )}
    />
  );
}

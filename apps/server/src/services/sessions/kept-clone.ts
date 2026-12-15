import type { Session, WorktreeCleanupOutcome } from "@agent-rishi/contracts";
import type { RunnerPort } from "../runner-port";

/** What a session's clone goes with: its container, or only its folder on a WSL or SSH target. */
export function cloneHolder(runner: RunnerPort): "container" | "clone" {
  const backend = runner.remote?.().backend;
  return backend === "wsl" || backend === "ssh" ? "clone" : "container";
}

/** The inbox text for a clone that archiving a project kept, with what to do about it. */
export function keptCloneItem(
  session: Session,
  result: WorktreeCleanupOutcome,
  holder: "container" | "clone",
): { title: string; body: string; notify: "failure" | "needs_you" } {
  const unpushed = result.status === "kept_changes";
  return {
    title: `Kept the ${holder} of ${session.title ?? session.purpose}`,
    body: `${result.message ?? `Its ${holder} couldn't be removed.`}\n\n${
      unpushed
        ? `Push the branch from the session, then try again to remove the ${holder}. To delete this work instead, try again and choose Delete anyway.`
        : `Try again once the ${holder} can be reached.`
    }`,
    notify: unpushed ? "needs_you" : "failure",
  };
}

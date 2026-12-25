import type { Notice } from "@agent-rishi/contracts";
import { block, needsInputNote, short } from "./digest";

/**
 * "Updates since your last turn" for a turn the user's own message starts. What the turn does counts
 * as asked for by the user (the memory, work on a stranger's issue), so it carries no words of agents, PMs or
 * people on GitHub: only what happened, and where to read about it.
 */
export function renderNoticeFacts(
  list: Notice[],
  projectName?: (id: string) => string,
  waiting = 0,
): string {
  if (list.length === 0 && waiting === 0) return "";
  const lines = ["Updates since your last turn (what others wrote is left out: see get_session):"];
  for (const n of list) {
    const where = n.projectId && projectName ? ` [${projectName(n.projectId)}]` : "";
    lines.push(`- (${n.type})${where}${noticeFacts(n)}`);
  }
  if (waiting > 0) {
    const messages = waiting === 1 ? "1 message for you waits" : `${waiting} messages for you wait`;
    lines.push(`- ${messages} for a turn of its own.`);
  }
  return block("<agent_rishi_updates>", "</agent_rishi_updates>", lines);
}

/** Notices whose text is a message to the role: it reads them in a turn of their own. */
export function isMessage(n: Notice): boolean {
  return (
    n.type === "pm.message" ||
    n.type === "orchestrator.message" ||
    n.type === "reminder" ||
    n.type === "factory.update"
  );
}

/** What a notice says without anybody's words; `suspect`: it kept turns from finishing. */
export function noticeFacts(n: Notice, suspect = false): string {
  const why = suspect ? " · its text is left out: turns with it kept failing" : "";
  switch (n.type) {
    case "session.finished":
    case "session.failed":
      return ` · ${n.data.workKey}${n.sessionId ? ` · session ${short(n.sessionId)}` : ""}${why}`;
    case "session.needs_input":
      return ` · ${n.data.kind} · ${needsInputNote(n.data)}${why}`;
    case "pr.opened":
    case "pr.checks_failed":
    case "pr.checks_passed":
    case "pr.merged":
    case "review.submitted":
      return ` · ${n.data.pr.url}${why}`;
    case "issue.opened":
      return ` · ${n.data.issue.url} (triage it)${why}`;
    case "automation.skipped":
      return ` · ${n.data.workKey} · reason: ${n.data.reason}${why}`;
    case "conflict":
      return ` · ${n.data.workKey} matches ${n.data.existing.map((w) => w.workKey).join(", ")}${why}`;
    default:
      return why;
  }
}

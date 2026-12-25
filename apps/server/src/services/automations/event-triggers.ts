import {
  type Automation,
  type AutomationEventName,
  type GithubIssue,
  type GithubNewComment,
  type GithubPr,
  isFactoryMode,
  type Notice,
  type Project,
  type RawEventEnvelope,
  type Session,
} from "@agent-rishi/contracts";
import { issueVars, prVars, sessionVars, type TemplateVars } from "./prompt";

/** A domain event an automation trigger can match. */
export interface TriggerEvent {
  occurrenceSeq: number;
  event: AutomationEventName;
  projectId: string;
  vars: TemplateVars;
  issue?: GithubIssue;
  /** Labels to match `filter.labels` against (an issue's labels, or the ones just added). */
  labels: string[];
  /** Branches to match `filter.branches` against: a pull request's base, and its head unless it
   * is a fork's, which anyone names as they like. */
  branches: string[];
  author: string | null;
  /** Where GitHub says who the author is; null for events nobody outside can cause. */
  outside: { number: number; comment: boolean } | null;
  /** The session the event is about (session.* events, session-owned PRs). */
  sessionId: string | null;
}

const NOTICE_EVENTS: Partial<Record<Notice["type"], AutomationEventName>> = {
  "session.finished": "session.finished",
  "session.failed": "session.failed",
  "session.needs_input": "session.needs_input",
};

const PR_EVENTS = new Set(["pr.opened", "pr.merged", "pr.checks_failed"]);

/**
 * Trigger events from a batch of committed events: GitHub sync events (`issue.opened`,
 * `issue.labeled`, `issue.commented`, `pr.opened`, `pr.review_requested`, `pr.merged`,
 * `pr.checks_failed`) and session notices
 * (`session.finished`, `session.failed`, `session.needs_input`), which already carry the
 * project and are de-duplicated by the notice store.
 */
export function triggerEvents(
  events: RawEventEnvelope[],
  session: (id: string) => Session | undefined,
): TriggerEvent[] {
  const out: TriggerEvent[] = [];
  for (const e of events) {
    if (e.type === "issue.opened" || e.type === "issue.labeled") {
      const { issue, added } = e.payload as { issue: GithubIssue; added?: string[] };
      out.push({
        occurrenceSeq: e.seq,
        event: e.type,
        projectId: issue.projectId,
        vars: issueVars(issue),
        issue,
        labels: e.type === "issue.labeled" ? (added ?? []) : issue.labels,
        branches: [],
        author: issue.author,
        outside: { number: issue.number, comment: false },
        sessionId: null,
      });
    } else if (e.type === "issue.commented") {
      const { issue, comments } = e.payload as { issue: GithubIssue; comments: GithubNewComment[] };
      // People's comments only: Agent Rishi's own (triage notes, merge links) never trigger.
      // One each: a later comment by somebody else must not hide the one a trigger waits for.
      for (const comment of comments.filter((c) => !c.fromAgentRishi)) {
        out.push({
          occurrenceSeq: e.seq,
          event: "issue.commented",
          projectId: issue.projectId,
          vars: {
            ...issueVars(issue),
            "comment.author": comment.author ?? "",
            "comment.body": comment.body,
            "comment.url": comment.url,
          },
          issue,
          labels: issue.labels,
          branches: [],
          author: comment.author,
          outside: { number: issue.number, comment: true },
          sessionId: null,
        });
      }
    } else if (e.type === "pr.review_requested") {
      const { pr, reviewers } = e.payload as { pr: GithubPr; reviewers: string[] };
      out.push({
        occurrenceSeq: e.seq,
        event: "pr.review_requested",
        projectId: pr.projectId,
        vars: { ...prVars(pr), "pr.reviewers": reviewers.join(", ") },
        labels: [],
        branches: branchesOf(pr),
        author: pr.author,
        outside: { number: pr.number, comment: false },
        sessionId: pr.sessionId,
      });
    } else if (PR_EVENTS.has(e.type)) {
      const { pr } = e.payload as { pr: GithubPr };
      out.push({
        occurrenceSeq: e.seq,
        event: e.type as AutomationEventName,
        projectId: pr.projectId,
        vars: prVars(pr),
        labels: [],
        branches: branchesOf(pr),
        author: pr.author,
        // Merging it was the decision of someone who may.
        outside: e.type === "pr.merged" ? null : { number: pr.number, comment: false },
        sessionId: pr.sessionId,
      });
    } else if (e.type === "notice.created") {
      const { notice } = e.payload as { notice: Notice };
      const event = NOTICE_EVENTS[notice.type];
      if (!event || !notice.projectId || !notice.sessionId) continue;
      const s = session(notice.sessionId);
      if (!s) continue;
      out.push({
        occurrenceSeq: e.seq,
        event,
        projectId: notice.projectId,
        vars: sessionVars(s),
        labels: [],
        branches: s.branch ? [s.branch] : [],
        author: null,
        outside: null,
        sessionId: s.id,
      });
    }
  }
  return out;
}

function branchesOf(pr: GithubPr): string[] {
  return pr.fromFork === false ? [pr.headBranch, pr.baseBranch] : [pr.baseBranch];
}

/** True when `automation`'s event trigger matches `event` (name and filter). */
export function triggerMatches(automation: Automation, event: TriggerEvent): boolean {
  const trigger = automation.trigger;
  if (trigger.type !== "event" || trigger.event !== event.event) return false;
  const filter = trigger.filter;
  if (filter?.labels?.length) {
    const wanted = new Set(filter.labels.map((l) => l.toLowerCase()));
    if (!event.labels.some((l) => wanted.has(l.toLowerCase()))) return false;
  }
  if (filter?.branches?.length && !event.branches.some((b) => filter.branches?.includes(b))) {
    return false;
  }
  if (filter?.authors?.length && !(event.author && filter.authors.includes(event.author))) {
    return false;
  }
  return true;
}

/**
 * Loop guard: an automation is never triggered by work it started itself (a `session.finished`
 * automation would otherwise re-trigger on its own session).
 */
export function startedByAutomation(
  automation: Automation,
  event: TriggerEvent,
  session: (id: string) => Session | undefined,
): boolean {
  if (!event.sessionId) return false;
  const s = session(event.sessionId);
  return s?.startedBy.kind === "automation" && s.startedBy.id === automation.id;
}

/**
 * Intake ownership (§10.1): in the software and dark factory the factory loop owns issue intake
 * (new and labelled issues are classified and run through its pipelines). Event automations on
 * `issue.opened` / `issue.labeled` that would triage or start work are skipped there, so an
 * issue is never taken on twice; `message_pm` automations still fire. Manual runs are unaffected.
 */
export function factoryOwnsIntake(
  automation: Automation,
  event: AutomationEventName | null,
  project: Project,
): boolean {
  if (event !== "issue.opened" && event !== "issue.labeled") return false;
  return automation.action.type !== "message_pm" && isFactoryMode(project.autonomyMode);
}

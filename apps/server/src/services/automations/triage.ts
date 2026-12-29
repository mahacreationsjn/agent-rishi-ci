import {
  type Automation,
  type AutomationRun,
  type AutonomyLevel,
  type GitHubIssueRef,
  type GithubIssue,
  type InboxItem,
  type Project,
  type Session,
  type StartedBy,
  StartSessionRequest,
  type StartSessionResponse,
  type TriageDecisionRequest,
  type TriageDecisionResponse,
  TriagePolicy,
  type TriageReport,
  type TriageReportResult,
} from "@agent-rishi/contracts";
import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { githubIssues } from "../../db/schema";
import { badRequest, conflict } from "../errors";
import { rowToIssue } from "../github/rows";
import type { InboxService } from "../inbox-service";
import type { OrchestrationService } from "../orchestration/orchestration-service";
import type { ProjectService } from "../projects/project-service";
import { sessionBudgetTarget } from "../sessions/claims";
import type { SessionRepo } from "../sessions/repo";
import type { SessionService } from "../sessions/session-service";
import { lowerAutonomy } from "./approval";
import {
  type AuthorTrust,
  AuthorTrustCheck,
  type TriageGithub,
  untrustedNote,
} from "./author-trust";
import { issueSessionPrompt, triageRequestText } from "./triage-prompts";

export interface TriageDeps {
  db: Db;
  inbox: InboxService;
  sessions: SessionService;
  repo: SessionRepo;
  projects: ProjectService;
  orchestration: () => OrchestrationService;
  /** Who opened an issue and whether they have write access (shared with the factory). */
  github: TriageGithub;
  /** The project's enabled triage automation, if any. */
  triageAutomation: (projectId: string, opts?: { evenPaused?: boolean }) => Automation | undefined;
  /**
   * The permission level of a session it starts: its policy's, capped at the level a person
   * approved (undefined: the project's default). The policy's own level when absent.
   */
  sessionAutonomy?: (automation: Automation, project: Project) => AutonomyLevel | undefined;
  /** The factory runs in this project and takes this issue on by itself. */
  factoryTakes?: (project: Project, issueNumber: number) => boolean;
  /** A report arrived: complete the triage runs waiting on this issue. */
  reported?: (projectId: string, issueNumber: number, decision: string) => void;
}

/** Inbox id of the "Should I take this on?" decision for an issue. */
export function triageItemId(projectId: string, issueNumber: number): string {
  return `triage:${projectId}:${issueNumber}`;
}

function policyOf(automation: Automation | undefined): TriagePolicy {
  const raw = automation?.action.type === "triage" ? automation.action.policy : undefined;
  return TriagePolicy.parse(raw ?? {});
}

/**
 * Issue triage (§10). A triage run hands the new issue to the project's PM with the policy;
 * the PM classifies it with its GitHub tools (`get_issue`, `list_issues`, `triage_issue`) and
 * calls `report_triage`. A `ready` issue then starts a session when the policy allows it, the
 * project is not in manual mode and its author is trusted; otherwise it becomes an inbox
 * decision that the user accepts (a session starts) or declines.
 *
 * On a public repository anyone can open an issue, and an issue is a prompt for an agent. So
 * only issues by trusted authors start work by themselves: the factory's trusted authors, the
 * account Agent Rishi uses on GitHub, and people with write access to the repository. The same
 * goes for whoever commented on it.
 */
export class TriageService {
  private readonly trust: AuthorTrustCheck;

  constructor(private readonly deps: TriageDeps) {
    this.trust = new AuthorTrustCheck(deps.github);
  }

  /** Send the triage request to the PM; returns the PM session id. */
  async request(
    project: Project,
    automation: Automation,
    run: AutomationRun,
    issue: GithubIssue | GitHubIssueRef,
  ): Promise<string> {
    const { text } = this.requestInput(project, automation, run, issue);
    const res = await this.deps
      .orchestration()
      .sendToRole("pm", project.id, { text, attachments: [] }, "queue", "automation");
    return res.sessionId;
  }

  requestInput(
    project: Project,
    automation: Automation,
    run: AutomationRun,
    issue: GithubIssue | GitHubIssueRef,
  ) {
    if (project.kind !== "github") throw badRequest("Triage needs a GitHub project", "not_github");
    const policy = policyOf(automation);
    const canStart = policy.autoStart && project.autonomyMode !== "manual";
    return {
      text: triageRequestText({ automation, run, issue, policy, canStart }),
      attachments: [],
    };
  }

  /** The PM's `report_triage`. */
  async report(project: Project, report: TriageReport): Promise<TriageReportResult> {
    try {
      return await this.act(project, report);
    } finally {
      this.deps.reported?.(project.id, report.issueNumber, report.decision);
    }
  }

  private async act(project: Project, report: TriageReport): Promise<TriageReportResult> {
    if (report.decision !== "ready") return { status: "recorded" };
    const automation = this.deps.triageAutomation(project.id);
    const policy = this.sessionPolicy(automation, project);
    const { issue } = this.syncedIssue(project, report.issueNumber);
    const trust = await this.workTrust(project, report.issueNumber);
    // Its loop has the issue already, or takes it in next: nobody is asked about it.
    if (trust.trusted && this.deps.factoryTakes?.(project, issue.number))
      return { status: "recorded" };
    if (automation && policy.autoStart && project.autonomyMode !== "manual" && trust.trusted) {
      const itemId = triageItemId(project.id, issue.number);
      const managed = this.deps.sessions.factoryBudgetAdmissionEnabled?.();
      const pending = managed
        ? this.deps.repo.queuedWithMeta().find(({ meta }) => meta?.pending?.triageItemId === itemId)
        : undefined;
      if (pending?.meta?.pending?.heldBy?.length) {
        return {
          status: "started",
          start: {
            status: "queued",
            sessionId: pending.session.id,
            behind: [],
            heldBy: pending.meta.pending.heldBy,
          },
        };
      }
      const start = await this.startForIssue(
        project,
        issue,
        report.summary,
        policy,
        {
          kind: "automation",
          id: automation.id,
        },
        undefined,
        managed ? itemId : undefined,
      );
      if (start.status === "queued" && start.heldBy?.length) {
        this.recordHeldStart(itemId, this.deps.repo.get(start.sessionId), report.summary);
      }
      return { status: "started", start };
    }
    const id = triageItemId(project.id, report.issueNumber);
    const existing = this.deps.inbox.find(id);
    if (existing?.status === "open") return { status: "inbox", inboxItemId: id };
    const now = new Date().toISOString();
    const item: InboxItem = {
      id,
      kind: "triage",
      status: "open",
      priority: "normal",
      notify: "automation",
      title: `Should I take this on? #${issue.number} ${issue.title ?? ""}`.trim(),
      body: trust.trusted
        ? report.summary
        : [report.summary, untrustedNote(trust)].filter((s) => s !== "").join("\n\n"),
      projectId: project.id,
      sessionId: null,
      threadId: null,
      itemId: null,
      requestId: null,
      issue,
      pr: null,
      automationRunId: null,
      createdAt: now,
      updatedAt: now,
      resolvedAt: null,
      resolution: null,
    };
    this.deps.inbox.put(item);
    return { status: "inbox", inboxItemId: id };
  }

  private recordHeldStart(id: string, session: Session, summary: string): void {
    const existing = this.deps.inbox.find(id);
    if (existing?.sessionId === session.id) return;
    const at = new Date().toISOString();
    this.deps.inbox.put({
      id,
      kind: "triage",
      status: "resolved",
      priority: "normal",
      notify: "automation",
      title:
        `Triage accepted automatically: #${session.issue?.number} ${session.issue?.title ?? ""}`.trim(),
      body: summary,
      projectId: session.projectId,
      sessionId: session.id,
      threadId: null,
      itemId: null,
      requestId: null,
      issue: session.issue,
      pr: null,
      automationRunId: null,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
      resolvedAt: at,
      resolution: { decision: "automatic", sessionId: session.id },
    });
  }

  async releaseHeldStarts(): Promise<void> {
    for (const { session, meta } of this.deps.repo.queuedWithMeta()) {
      const itemId = meta?.pending?.triageItemId;
      if (!itemId || !session.projectId || !session.issue) continue;
      const project = this.deps.projects.list().find((entry) => entry.id === session.projectId);
      if (project?.archivedAt) continue;
      const automation = project && this.deps.triageAutomation(project.id);
      if (
        !project ||
        automation?.id !== session.startedBy.id ||
        project.autonomyMode === "manual" ||
        !policyOf(automation).autoStart ||
        this.issueClosed(project.id, session.issue.number)
      ) {
        await this.deps.sessions.stop(session.id);
        continue;
      }
      this.recordHeldStart(itemId, session, session.purpose);
      // A pinned stopped connection cannot dispatch. Routed starts are admitted again by routing.
      if (
        !meta?.pending?.routable &&
        this.deps.sessions.budgetHolds(sessionBudgetTarget(session)).length > 0
      )
        continue;
      const policy = this.sessionPolicy(automation, project);
      const autonomy = lowerAutonomy(session.autonomy, policy.autonomy ?? session.autonomy);
      if (autonomy !== session.autonomy) {
        this.deps.repo.update(session.id, (s) => ({ ...s, autonomy }));
      }
      const trust = await this.workTrust(project, session.issue.number);
      if (trust.trusted) await this.deps.sessions.releaseHeldStart(session, "automation");
      // Not checked: GitHub can't be asked right now, so the start waits for a later sweep.
      else if (trust.checked) await this.deps.sessions.stop(session.id);
    }
  }

  private issueClosed(projectId: string, number: number): boolean {
    const row = this.deps.db
      .select()
      .from(githubIssues)
      .where(and(eq(githubIssues.projectId, projectId), eq(githubIssues.number, number)))
      .get();
    return Boolean(row && rowToIssue(row).state === "closed");
  }

  /** Accept a triage decision: start a session for the issue and close the item. */
  async accept(itemId: string, req: TriageDecisionRequest): Promise<TriageDecisionResponse> {
    const item = this.openItem(itemId);
    const project = this.deps.projects.get(item.projectId ?? "");
    if (!item.issue) throw badRequest("The decision has no issue", "no_issue");
    const automation = this.deps.triageAutomation(project.id, { evenPaused: true });
    const policy = this.sessionPolicy(automation, project);
    const start = await this.startForIssue(
      project,
      item.issue,
      item.body ?? "",
      { ...policy, provider: req.provider ?? policy.provider, model: req.model ?? policy.model },
      { kind: "user" },
      req.conflict,
    );
    if (start.status === "conflict") return { item, start };
    const closed = this.deps.inbox.close(item, "resolved", {
      decision: "accept",
      start: JSON.parse(JSON.stringify(start)),
    });
    return { item: closed, start };
  }

  /** Decline: close the item; the issue keeps its triage labels. */
  decline(itemId: string, req: TriageDecisionRequest): TriageDecisionResponse {
    const item = this.openItem(itemId);
    const closed = this.deps.inbox.close(item, "dismissed", {
      decision: "decline",
      ...(req.reason ? { reason: req.reason } : {}),
    });
    return { item: closed, start: null };
  }

  /** The policy for the sessions it starts, at no more than the approved permission level. */
  private sessionPolicy(automation: Automation | undefined, project: Project): TriagePolicy {
    const policy = policyOf(automation);
    if (!automation || !this.deps.sessionAutonomy) return policy;
    return { ...policy, autonomy: this.deps.sessionAutonomy(automation, project) };
  }

  private openItem(itemId: string): InboxItem {
    const item = this.deps.inbox.get(itemId);
    if (item.kind !== "triage") throw badRequest("Not a triage decision", "not_triage");
    if (item.status !== "open") throw conflict("The decision was already made", "resolved");
    return item;
  }

  private async startForIssue(
    project: Project,
    issue: GitHubIssueRef,
    summary: string,
    policy: TriagePolicy,
    startedBy: StartedBy,
    decision?: TriageDecisionRequest["conflict"],
    triageItemId?: string,
  ): Promise<StartSessionResponse> {
    const title = issue.title ?? `Issue #${issue.number}`;
    const prompt = issueSessionPrompt(issue, summary);
    return this.deps.sessions.start(
      StartSessionRequest.parse({
        projectId: project.id,
        role: "agent",
        provider: policy.provider,
        model: policy.model,
        autonomy: policy.autonomy,
        purpose: `Resolve #${issue.number}: ${title}`.slice(0, 300),
        workKey: `issue:${issue.number}`,
        startedBy,
        title: `#${issue.number} ${title}`.slice(0, 200),
        issue,
        // The triage automation wrote the brief, whoever accepted it.
        input: { text: prompt, attachments: [], from: "automation" },
        conflict: decision,
      }),
      { triageItemId },
    );
  }

  /** The same for the whole issue: its author, and everyone who commented. */
  private workTrust(project: Project, number: number): Promise<AuthorTrust> {
    return this.trust.work(project, number, this.syncedIssue(project, number));
  }

  /** Whether the author of issue `number` is trusted (`AuthorTrustCheck`). */
  issueAuthorTrust(project: Project, number: number): Promise<AuthorTrust> {
    return this.trust.author(project, number, this.syncedIssue(project, number));
  }

  /** Whether text by `author` may start work (`AuthorTrustCheck`). */
  mayStartWork(...args: Parameters<AuthorTrustCheck["mayStartWork"]>): Promise<boolean> {
    return this.trust.mayStartWork(...args);
  }

  /** The synced issue and its author when known, else a link built from the repository. */
  private syncedIssue(
    project: Project,
    number: number,
  ): { issue: GitHubIssueRef; author: string | null; body: string | null } {
    const row = this.deps.db
      .select()
      .from(githubIssues)
      .where(and(eq(githubIssues.projectId, project.id), eq(githubIssues.number, number)))
      .get();
    if (row) {
      const issue = rowToIssue(row);
      const { url, title, author, body } = issue;
      return { issue: { number, url, title }, author, body: body ?? null };
    }
    if (project.kind !== "github") throw badRequest("Triage needs a GitHub project", "not_github");
    const url = `https://github.com/${project.github.owner}/${project.github.repo}/issues/${number}`;
    return { issue: { number, url }, author: null, body: null };
  }
}

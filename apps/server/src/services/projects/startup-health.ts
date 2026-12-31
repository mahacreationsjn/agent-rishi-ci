import { join } from "node:path";
import type { InboxItem, Project, RepoHealthReport } from "@agent-rishi/contracts";
import { eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { checkpoints } from "../../db/schema";
import type { EventStore } from "../../events/store";
import { errorMessage } from "../errors";
import type { RunnerPort } from "../runner-port";
import type { RecoverySummary } from "../sessions/recovery";

export interface StartupHealthDeps {
  db: Db;
  store: EventStore;
  projects: { list(): Project[] };
  home: string;
  /** True when the previous run ended uncleanly (lock file remained on disk). */
  uncleanShutdown: boolean;
  /** Stable id for this server boot (keeps the summary Inbox item unique per boot). */
  bootId?: string;
  log?: (message: string) => void;
  now?: () => Date;
}

const CHECKPOINT_REF_RE = /^refs\/agent-rishi\/checkpoints\/([^/]+)\/(\d+)$/;

/** Minimum time between read-only re-checks of a project paused for repository damage. */
export const RECHECK_COOLDOWN_MS = 30_000;

/**
 * Whether a health report blocks starting new work in the project. Damage confined to an old
 * worktree's own metadata files is reported in the Inbox, but does not harm new worktrees or
 * fetches and therefore does not block the whole project.
 */
export function hasBlockingDamage(report: RepoHealthReport): boolean {
  return report.damagedUserItems.length > 0 || report.fetchAfterRepair === "damaged";
}

/** Format a human-readable summary of a damaged repository for errors and Inbox notices. */
export function formatDamagedRepoMessage(
  project: Pick<Project, "name">,
  report: RepoHealthReport,
): string {
  const parts: string[] = [];
  if (report.damagedUserItems.length > 0) {
    parts.push(
      report.damagedUserItems
        .map(
          (i) =>
            `${i.kind} ${i.name} (${i.reason}: ${i.detail}; inspect with \`${i.inspectCommand}\`)`,
        )
        .join("; "),
    );
  }
  if (report.fetchAfterRepair === "damaged") {
    parts.push(`git fetch still failed as damaged (${report.fetchError ?? "unknown error"})`);
  }
  return `Repository for "${project.name}" is damaged — new work is paused until it is checked. Nothing of yours was modified. ${parts.join(" ")}`.trim();
}

/**
 * Checks project repositories after an unclean stop on the runner that hosts each repo:
 * - Moves only damaged loose refs under `refs/agent-rishi/` into `<home>/quarantine/git-refs`.
 * - Marks matching checkpoints as lost (`checkpoint.lost`), so undo offers the one before.
 * - Never modifies user branches, tags, remotes, HEAD, index or objects; reports them with a
 *   read-only command that shows more and blocks new work in that project until repaired.
 * - Posts exactly one Inbox item after an unclean stop (once per runner per boot) when anything
 *   was repaired, lost, damaged, or resumed/interrupted; posts nothing after clean stops.
 */
export class StartupHealthService {
  private readonly damaged = new Map<string, { report: RepoHealthReport; checkedAt: number }>();
  private readonly reportsByRunner = new Map<string, RepoHealthReport[]>();
  private readonly checkedRunners = new Set<string>();
  private readonly publishedRunners = new Set<string>();
  private readonly bootId: string;
  private readonly now: () => Date;

  constructor(private readonly deps: StartupHealthDeps) {
    this.now = deps.now ?? (() => new Date());
    this.bootId = deps.bootId ?? this.now().toISOString().replace(/[:.]/g, "-");
  }

  /** Health report for a project that still has blocking damage, if any. */
  damagedProject(projectId: string): RepoHealthReport | undefined {
    return this.damaged.get(projectId)?.report;
  }

  /** Error message blocking new work in a damaged project, or null when healthy. */
  damagedMessage(projectId: string): string | null {
    const entry = this.damaged.get(projectId);
    if (!entry) return null;
    const project = this.deps.projects.list().find((p) => p.id === projectId);
    return formatDamagedRepoMessage(project ?? { name: projectId }, entry.report);
  }

  /**
   * Before refusing new work in a project marked damaged, re-check it read-only (at most once
   * every `RECHECK_COOLDOWN_MS`) and lift the block automatically once the damage is gone.
   */
  async checkRepoDamaged(projectId: string, runner: RunnerPort): Promise<string | null> {
    const entry = this.damaged.get(projectId);
    if (!entry) return null;
    const nowMs = this.now().getTime();
    const project = this.deps.projects.list().find((p) => p.id === projectId);
    if (!project) {
      this.damaged.delete(projectId);
      return null;
    }
    if (nowMs - entry.checkedAt < RECHECK_COOLDOWN_MS) {
      return formatDamagedRepoMessage(project, entry.report);
    }
    try {
      const fresh = await runner.request(
        {
          name: "git.checkHealth",
          repoPath: project.path,
          repair: false,
          fetchAfterRepair: false,
        },
        30_000,
      );
      if (!hasBlockingDamage(fresh)) {
        this.damaged.delete(projectId);
        return null;
      }
      this.damaged.set(projectId, { report: fresh, checkedAt: nowMs });
      return formatDamagedRepoMessage(project, fresh);
    } catch (error) {
      this.deps.log?.(`startup-health: recheck ${project.name}: ${errorMessage(error)}`);
      this.damaged.set(projectId, { report: entry.report, checkedAt: nowMs });
      return formatDamagedRepoMessage(project, entry.report);
    }
  }

  /** Projects hosted by this runner (local runner hosts projects without a remote execution target). */
  private projectsForRunner(runner: RunnerPort): Project[] {
    return this.deps.projects.list().filter((p) => {
      if (!p.isGitRepo) return false;
      if (!runner.remote) return !p.execution?.targetId;
      return false;
    });
  }

  /**
   * Check every git project hosted on `runner` when the last stop was unclean (or `force` is set).
   * Returns the collected reports (empty when skipped). Never throws.
   */
  async checkRunner(
    runnerId: string,
    runner: RunnerPort,
    opts: { force?: boolean } = {},
  ): Promise<RepoHealthReport[]> {
    const shouldCheck = opts.force === true || this.deps.uncleanShutdown;
    if (!shouldCheck || this.checkedRunners.has(runnerId)) return [];
    this.checkedRunners.add(runnerId);

    const quarantineDir = join(this.deps.home, "quarantine", "git-refs");
    const reports: RepoHealthReport[] = [];
    for (const project of this.projectsForRunner(runner)) {
      try {
        const report = await runner.request(
          {
            name: "git.checkHealth",
            repoPath: project.path,
            repair: true,
            quarantineDir,
            fetchAfterRepair: true,
          },
          120_000,
        );
        reports.push(report);
        this.recordLostCheckpoints(report);
        if (hasBlockingDamage(report)) {
          this.damaged.set(project.id, { report, checkedAt: this.now().getTime() });
        } else {
          this.damaged.delete(project.id);
        }
      } catch (error) {
        this.deps.log?.(`startup-health: ${project.name}: ${errorMessage(error)}`);
      }
    }
    this.reportsByRunner.set(runnerId, reports);
    return reports;
  }

  /** Emit `checkpoint.lost` for every damaged `refs/agent-rishi/checkpoints/...` ref found. */
  private recordLostCheckpoints(report: RepoHealthReport): void {
    const at = this.now().toISOString();
    const events: Array<{
      type: "checkpoint.lost";
      sessionId: string;
      payload: {
        sessionId: string;
        ref: string;
        index?: number;
        reason: string;
        movedTo: string | null;
        at: string;
      };
    }> = [];
    for (const damaged of report.damagedOwnRefs) {
      if (damaged.movedTo === null) continue;
      const rows = this.deps.db
        .select({ sessionId: checkpoints.sessionId, index: checkpoints.index })
        .from(checkpoints)
        .where(eq(checkpoints.ref, damaged.ref))
        .all();
      const reason = `${damaged.reason}: ${damaged.detail}`;
      if (rows.length > 0) {
        for (const row of rows) {
          events.push({
            type: "checkpoint.lost",
            sessionId: row.sessionId,
            payload: {
              sessionId: row.sessionId,
              ref: damaged.ref,
              index: row.index,
              reason,
              movedTo: damaged.movedTo,
              at,
            },
          });
        }
        continue;
      }
      const match = CHECKPOINT_REF_RE.exec(damaged.ref);
      if (match) {
        const sessionId = match[1] as string;
        const index = Number(match[2]);
        events.push({
          type: "checkpoint.lost",
          sessionId,
          payload: { sessionId, ref: damaged.ref, index, reason, movedTo: damaged.movedTo, at },
        });
      }
    }
    if (events.length > 0) this.deps.store.append(events);
  }

  /**
   * Post one Inbox summary item for `runnerId` after an unclean stop (once per runner per boot)
   * if anything was repaired, lost, damaged, or resumed/interrupted. Posts nothing after a clean
   * stop, on runner reconnects in the same boot, or when everything was healthy.
   */
  publishSummary(runnerId: string, recovery?: RecoverySummary): InboxItem | null {
    if (!this.deps.uncleanShutdown || this.publishedRunners.has(runnerId)) return null;
    this.publishedRunners.add(runnerId);
    const reports = this.reportsByRunner.get(runnerId) ?? [];
    const repaired = reports.flatMap((r) =>
      r.damagedOwnRefs.filter((d) => d.movedTo !== null).map((d) => ({ repo: r.repoPath, ...d })),
    );
    const userDamaged = reports.flatMap((r) =>
      r.damagedUserItems.map((u) => ({ repo: r.repoPath, ...u })),
    );
    const worktreesDamaged = reports.flatMap((r) =>
      r.damagedWorktrees.map((w) => ({ repo: r.repoPath, ...w })),
    );
    const fetchDamaged = reports.filter((r) => r.fetchAfterRepair === "damaged");
    const resumed = recovery?.resumed ?? [];
    const interrupted = recovery?.interrupted ?? [];

    const hasFindings =
      repaired.length > 0 ||
      userDamaged.length > 0 ||
      worktreesDamaged.length > 0 ||
      fetchDamaged.length > 0 ||
      resumed.length > 0 ||
      interrupted.length > 0;
    if (!hasFindings) return null;

    const totalRefs = reports.reduce((n, r) => n + r.checkedRefs, 0);
    const totalWorktrees = reports.reduce((n, r) => n + r.checkedWorktrees, 0);
    const severe = userDamaged.length > 0 || worktreesDamaged.length > 0 || fetchDamaged.length > 0;

    const sentences: string[] = [];
    if (reports.length > 0) {
      sentences.push(
        `Checked ${reports.length} repositor${reports.length === 1 ? "y" : "ies"} (${totalRefs} refs, ${totalWorktrees} worktrees) after an unclean stop.`,
      );
    }
    if (repaired.length > 0) {
      const list = repaired.map((r) => `${r.ref} (${r.reason}, moved to ${r.movedTo})`).join("; ");
      sentences.push(
        `Repaired ${repaired.length} Agent Rishi ref${repaired.length === 1 ? "" : "s"} (moved aside, never deleted; those checkpoints are marked lost and undo offers the one before): ${list}.`,
      );
    }
    if (userDamaged.length > 0) {
      const list = userDamaged
        .map((u) => `${u.kind} ${u.name} in ${u.repo} (${u.reason}; run \`${u.inspectCommand}\`)`)
        .join("; ");
      sentences.push(
        `Found ${userDamaged.length} damaged user item${userDamaged.length === 1 ? "" : "s"} (left untouched; new work in those projects is paused): ${list}.`,
      );
    }
    if (worktreesDamaged.length > 0) {
      const list = worktreesDamaged
        .map((w) => `${w.path} (empty: ${w.emptyFiles.join(", ")})`)
        .join("; ");
      sentences.push(
        `Found ${worktreesDamaged.length} worktree${worktreesDamaged.length === 1 ? "" : "s"} with empty metadata files: ${list}.`,
      );
    }
    if (fetchDamaged.length > 0) {
      sentences.push(
        `Fetch still failed as damaged in ${fetchDamaged.map((r) => `${r.repoPath} (${r.fetchError ?? "unknown"})`).join("; ")}.`,
      );
    }
    if (resumed.length > 0) {
      sentences.push(
        `Resumed ${resumed.length} session${resumed.length === 1 ? "" : "s"} cut off mid-turn (${resumed.join(", ")}); uncommitted files were kept.`,
      );
    }
    if (interrupted.length > 0) {
      sentences.push(
        `${interrupted.length} session${interrupted.length === 1 ? "" : "s"} could not resume automatically and were marked interrupted (${interrupted.join(", ")}).`,
      );
    }

    const at = this.now().toISOString();
    const title = severe
      ? "Repository damage found after unclean stop"
      : repaired.length > 0
        ? `Recovered ${repaired.length} damaged checkpoint ref${repaired.length === 1 ? "" : "s"} after unclean stop`
        : `Recovered ${resumed.length + interrupted.length} interrupted session${resumed.length + interrupted.length === 1 ? "" : "s"} after restart`;
    const item: InboxItem = {
      id: `inbox:startup-health:${this.bootId}:${runnerId}`,
      kind: "message",
      status: "open",
      priority: severe ? "high" : "normal",
      notify: severe ? "failure" : "needs_you",
      title,
      body: sentences.join(" "),
      projectId: null,
      sessionId: null,
      threadId: null,
      itemId: null,
      requestId: null,
      issue: null,
      pr: null,
      automationRunId: null,
      createdAt: at,
      updatedAt: at,
      resolvedAt: null,
      resolution: null,
    };
    this.deps.store.append([{ type: "inbox.created", sessionId: null, payload: { item } }]);
    return item;
  }
}

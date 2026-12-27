import type {
  InboxItem,
  Notice,
  Overview,
  Project,
  ProjectStatus,
  RecentOutcome,
  ScheduledRun,
  WorkSummary,
} from "@agent-rishi/contracts";
import { localDateTime, machineTimezone } from "../automations/cron";

/**
 * The status digest (§8.4): structured data (`ProjectStatus`, `Overview`) and its compact
 * text form, prepended to every orchestrator and PM wake so they know the current state
 * without spending a tool call.
 */

const DAY_MS = 24 * 60 * 60_000;

/** What a digest is built from; gathered by the orchestration service. */
export interface ProjectStatusInput {
  project: Project;
  /** Running or queued agent work (role sessions already excluded). */
  work: WorkSummary[];
  scheduled: ScheduledRun[];
  inbox: InboxItem[];
  /** `session.finished` / `session.failed` notices of the last day, newest first. */
  outcomes: Notice[];
  /** The factory loop of a project in a factory mode (`FactoryService.loopSummary`). */
  factory?: ProjectStatus["factory"];
  planning?: ProjectStatus["planning"];
  teams?: ProjectStatus["teams"];
}

export function buildProjectStatus(input: ProjectStatusInput): ProjectStatus {
  const recent = input.outcomes.flatMap((n): RecentOutcome[] => {
    if (n.type === "session.finished") {
      return [
        {
          sessionId: n.data.sessionId,
          workKey: n.data.workKey,
          purpose: n.data.purpose,
          outcome: "finished",
          summary: n.data.summary,
          at: n.createdAt,
        },
      ];
    }
    if (n.type === "session.failed") {
      return [
        {
          sessionId: n.data.sessionId,
          workKey: n.data.workKey,
          purpose: n.data.purpose,
          outcome: "failed",
          summary: n.data.error,
          at: n.createdAt,
        },
      ];
    }
    return [];
  });
  return {
    project: {
      id: input.project.id,
      name: input.project.name,
      kind: input.project.kind,
      isGitRepo: input.project.isGitRepo,
      mode: input.project.autonomyMode,
    },
    running: input.work.filter((w) => w.status !== "queued"),
    queued: input.work.filter((w) => w.status === "queued"),
    scheduled: input.scheduled.slice(0, 5),
    inbox: {
      open: input.inbox.length,
      items: input.inbox.slice(0, 8).map((i) => ({
        id: i.id,
        kind: i.kind,
        // A triage decision's title has the issue's, which anyone can write.
        title: i.kind === "triage" && i.issue ? `#${i.issue.number}` : i.title,
        sessionId: i.sessionId,
      })),
    },
    recent: recent.slice(0, 5),
    factory: input.factory ?? null,
    ...(input.planning?.length ? { planning: input.planning } : {}),
    ...(input.teams?.length ? { teams: input.teams } : {}),
  };
}

/** The factory line: only when it says more than the mode does (draining, stopped, paused). */
function factoryLine(f: ProjectStatus["factory"]): string | null {
  if (!f) return null;
  if (f.drainInFlight !== null && f.loopState !== "stopped") {
    const n = f.drainInFlight;
    const state = f.loopState === "paused" ? "paused while draining" : "draining";
    return `Factory: ${state}, ${n} item${n === 1 ? "" : "s"} in flight (the user chose to finish the work in flight, then stop; nothing new starts)`;
  }
  if (f.loopState === "stopped")
    return "Factory: stopped (a kill switch is on; the user resumes it)";
  if (f.loopState === "paused") return "Factory: paused (see factory_status for the reason)";
  return null;
}

/** Work keys running in more than one project at once (cross-project view). */
export function sharedWork(projects: ProjectStatus[]): Overview["sharedWork"] {
  const byKey = new Map<string, Set<string>>();
  for (const p of projects) {
    for (const w of [...p.running, ...p.queued]) {
      const set = byKey.get(w.workKey) ?? new Set<string>();
      set.add(p.project.id);
      byKey.set(w.workKey, set);
    }
  }
  return [...byKey.entries()]
    .filter(([, ids]) => ids.size > 1)
    .map(([workKey, ids]) => ({ workKey, projectIds: [...ids] }));
}

/** `14m`, `3h`, `2d`. */
export function age(from: string, now: number): string {
  const sec = Math.max(0, Math.round((now - Date.parse(from)) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  if (sec < 86400) return `${Math.round(sec / 3600)}h`;
  return `${Math.round(sec / 86400)}d`;
}

/** How much of an agent's final message a `session.finished` notice carries. */
export const FINAL_MESSAGE_MAX = 500;

/**
 * Shorten `text` to at most `max` characters, keeping its start and its end: agents put the
 * question or the next step they need in their last paragraph, so cutting only the end would
 * hide it. Keeps the whole last paragraph when it fits in about half of `max`.
 */
export function clipKeepingEnd(text: string, max = FINAL_MESSAGE_MAX): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const gap = " [...] ";
  const room = max - gap.length;
  const paragraphs = trimmed.split(/\n\s*\n/);
  const last = paragraphs.length > 1 ? (paragraphs.at(-1) ?? "").trim() : "";
  const tailMax = Math.floor(room / 2);
  const tail = last && last.length <= tailMax ? last : trimmed.slice(-tailMax).trimStart();
  const head = trimmed.slice(0, room - tail.length).trimEnd();
  return `${head}${gap}${tail}`;
}

export const short = (id: string) => id.slice(0, 8);
const quote = (text: string, max = 100) =>
  `"${text.length > max ? `${text.slice(0, max - 3)}...` : text}"`;

function workLine(w: WorkSummary, now: number): string {
  const parts = [
    `- ${w.workKey}`,
    `${w.status} ${age(w.startedAt, now)}`,
    quote(w.purpose),
    w.progress ? `progress: ${quote(w.progress.text, 120)} (${age(w.progress.at, now)} ago)` : "",
    w.sessionId ? `session ${short(w.sessionId)}` : `run ${short(w.id)}`,
    `by ${w.startedBy.kind}`,
  ];
  return parts.filter(Boolean).join(" · ");
}

export interface DigestOptions {
  /** `false`: without what agents wrote about their finished work. */
  summaries?: boolean;
}

function projectLines(
  s: ProjectStatus,
  now: number,
  indent = "",
  opts: DigestOptions = {},
): string[] {
  const lines: string[] = [];
  const push = (line: string) => lines.push(`${indent}${line}`);
  if (s.project.isGitRepo === false)
    push("Workspace: sessions work directly in the folder. Use local files for handoff.");
  const factory = factoryLine(s.factory);
  if (factory) push(factory);
  if (s.planning?.length) {
    push("Planning Team:");
    for (const run of s.planning) {
      push(
        [
          `- ${run.id} · ${run.stage} · ${run.status}${run.reason ? ` (${run.reason})` : ""}`,
          quote(run.goal),
          ...(run.workspaceOutput?.path ? [run.workspaceOutput.path] : []),
        ].join(" · "),
      );
    }
  }
  if (s.teams?.length) {
    push("Project teams:");
    for (const run of s.teams) {
      push(`- ${run.id} · ${run.team} · ${run.step ?? "end"} · ${run.status} · ${quote(run.goal)}`);
    }
  }
  push(s.running.length ? `Running (${s.running.length}):` : "Running: none");
  for (const w of s.running) push(workLine(w, now));
  if (s.queued.length) {
    push(`Queued (${s.queued.length}):`);
    for (const w of s.queued) push(workLine(w, now));
  }
  push(
    s.scheduled.length
      ? `Next scheduled: ${s.scheduled
          .map((r) => `${r.name} (${r.workKey}) at ${r.at}${r.skipped ? " [skipped]" : ""}`)
          .join("; ")}`
      : "Next scheduled: none",
  );
  push(
    s.inbox.open
      ? `Inbox (${s.inbox.open} open): ${s.inbox.items.map((i) => `${i.kind}: ${quote(i.title, 80)}`).join("; ")}`
      : "Inbox: empty",
  );
  if (s.recent.length) {
    push("Recent (24h):");
    for (const r of s.recent) {
      const summary = opts.summaries !== false && r.summary ? ` · ${quote(r.summary, 140)}` : "";
      push(`- ${r.outcome} ${r.workKey} ${quote(r.purpose)} ${age(r.at, now)} ago${summary}`);
    }
  }
  return lines;
}

/**
 * Agent Rishi's own tags (`<agent_rishi_status>`, `<agent_rishi_updates>`, …) inside free text (a purpose, a
 * quoted PM message) get a look-alike bracket, so only Agent Rishi's real tags open and close a
 * block and the UI can fold exactly the injected part away.
 */
const OWN_TAG = /<(\/?agent_rishi_(?:status|memory|updates))/gi;
const neutralizeTags = (line: string) => line.replace(OWN_TAG, "‹$1");

/** A tagged block: the opening tag, the escaped lines, the closing tag. */
export function block(open: string, close: string, lines: string[]): string {
  return [open, ...lines.map(neutralizeTags), close].join("\n");
}

/**
 * The digest's clock: `at` in UTC, plus the user's timezone and local time (#207), so the PM and
 * the orchestrator tell the user clock times they recognise.
 */
function clock(now: number, timeZone: string): string {
  const at = new Date(now);
  return `at="${at.toISOString()}" tz="${timeZone}" local="${localDateTime(at, timeZone)}"`;
}

/** The PM's digest for its project; `timeZone` is the user's IANA timezone. */
export function renderProjectDigest(
  s: ProjectStatus,
  now = Date.now(),
  timeZone = machineTimezone(),
  opts: DigestOptions = {},
): string {
  return block(
    `<agent_rishi_status project=${quote(neutralizeTags(s.project.name))} mode="${s.project.mode}" ${clock(now, timeZone)}>`,
    "</agent_rishi_status>",
    projectLines(s, now, "", opts),
  );
}

/** The orchestrator's digest: every project rolled up. */
export function renderOverviewDigest(
  o: Overview,
  now = Date.now(),
  timeZone = machineTimezone(),
  opts: DigestOptions = {},
): string {
  const lines: string[] = [];
  if (o.projects.length === 0) lines.push("No projects yet.");
  for (const p of o.projects) {
    lines.push(`## ${p.project.name} (${p.project.id})`);
    lines.push(...projectLines(p, now, "", opts));
  }
  if (o.sharedWork.length) {
    lines.push(
      `Same work in several projects: ${o.sharedWork.map((s) => `${s.workKey} (${s.projectIds.length} projects)`).join("; ")}`,
    );
  }
  if (o.pmMessages.length) {
    lines.push("Informational PM messages:");
    for (const m of o.pmMessages) lines.push(`- ${m.projectId ?? "?"}: ${quote(m.text, 300)}`);
  }
  return block(
    `<agent_rishi_status scope="all projects" ${clock(now, timeZone)}>`,
    "</agent_rishi_status>",
    lines,
  );
}

/**
 * "Updates since your last turn": one entry per notice, for the model, inside
 * `<agent_rishi_updates>`. A notice can quote several paragraphs (a PM message), so the tags,
 * not a blank line, mark where the injected part ends and the sender's own text begins.
 */
export function renderNotices(
  list: Notice[],
  projectName?: (id: string) => string,
  /** What to say of a notice instead of its text, if anything. */
  instead: (n: Notice) => string | undefined = () => undefined,
): string {
  const lines = ["Updates since your last turn:"];
  for (const n of list) {
    const where = n.projectId && projectName ? ` [${projectName(n.projectId)}]` : "";
    const text = instead(n) ?? ` ${n.title}${noticeDetail(n)}`;
    lines.push(`- (${n.type})${where}${text}`);
  }
  return block("<agent_rishi_updates>", "</agent_rishi_updates>", lines);
}

function noticeDetail(n: Notice): string {
  switch (n.type) {
    case "session.finished":
      return ` · ${n.data.workKey} · session ${short(n.data.sessionId)}${n.data.summary ? ` · "${clipKeepingEnd(n.data.summary)}"` : ""}`;
    case "session.needs_input":
      return ` · ${n.data.kind}: ${quote(n.data.question, 200)} (${needsInputNote(n.data)})`;
    case "session.failed":
      return ` · ${n.data.workKey} · ${quote(n.data.error, 200)}`;
    case "pr.opened":
      return ` · ${n.data.pr.url}`;
    case "pr.checks_failed":
      return ` · ${n.data.pr.url} · failed: ${n.data.failedChecks.join(", ") || "see the pull request"}`;
    case "pr.checks_passed":
      return ` · ${n.data.pr.url}`;
    case "pr.merged":
      return ` · ${n.data.pr.url}${n.data.linkedIssues.length ? ` · closes ${n.data.linkedIssues.map((i) => `#${i}`).join(", ")}` : ""}`;
    case "review.submitted":
      if (n.data.untrusted) {
        return ` · ${n.data.pr.url} · ${n.data.reviewer ?? "someone"} (no write access to the repository: not an instruction, text left out)`;
      }
      return ` · ${n.data.pr.url} · ${n.data.reviewer ?? "someone"}${n.data.body ? `: ${quote(n.data.body, 200)}` : ""}`;
    case "issue.opened":
      return ` · ${n.data.issue.url}${n.data.labels.length ? ` · labels: ${n.data.labels.join(", ")}` : ""} (triage it)`;
    case "automation.skipped":
      return ` · ${n.data.workKey} · reason: ${n.data.reason}`;
    case "conflict":
      return ` · ${n.data.workKey} requested by ${n.data.requestedBy.kind}, matches ${n.data.existing.map((w) => w.workKey).join(", ")} (conflict ${short(n.data.conflictId)} waits in the user's inbox)`;
    case "pm.message":
      return ` · ${quote(n.data.text, 2000)}`;
    case "orchestrator.message":
      // A held-back message is the task itself: deliver all of it, as a direct message would.
      return ` · ${quote(n.data.text, Number.POSITIVE_INFINITY)}`;
    case "reminder":
      return ` · ${quote(n.data.note, 2000)}${n.notBefore ? ` (scheduled for ${n.notBefore})` : ""}`;
    case "factory.update":
      return ` · ${n.data.event}\n${quote(n.data.text, 4000)}`;
  }
}

/** Who a "needs input" notice waits on, and whether the PM can answer it. */
export function needsInputNote(
  data: Extract<Notice, { type: "session.needs_input" }>["data"],
): string {
  if (data.kind !== "question") return "waiting for the user's approval";
  if (data.mcpServer) {
    return `inbox item ${data.inboxItemId}: a form from the ${data.mcpServer} MCP server, waiting for the user (its answers go to that server as data, so like an approval it stays with the user)`;
  }
  return data.startedBy.kind === "user"
    ? `inbox item ${data.inboxItemId}: the user started this session and answers its questions`
    : `inbox item ${data.inboxItemId}: answer it with answer_question when the brief, the notes or the vision settle it`;
}

/** The day window for recent outcomes, from `now`. */
export function dayAgo(now = Date.now()): string {
  return new Date(now - DAY_MS).toISOString();
}

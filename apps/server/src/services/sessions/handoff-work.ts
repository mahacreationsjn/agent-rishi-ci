import type { ItemOf, Project, Session, StartedBy, Turn } from "@agent-rishi/contracts";
import { badRequest, conflict, type ServiceError } from "../errors";
import { UNTRUSTED_INPUT } from "../factory/prompts";
import type { ProjectService } from "../projects/project-service";
import { type RunnerPort, toServiceError } from "../runner-port";
import type { UtilityService } from "../utility";
import { buildHandoffBrief, handoffTranscript, quotesUntrustedInput } from "./handoff-brief";
import type { SessionRepo } from "./repo";
import { requireGitRepo } from "./start-workspace";
import {
  confirmedCheckpoint,
  movesOf,
  type SourceTurn,
  sourceCheckpoint,
  sourceTurn,
  turnLine,
} from "./turn-line";

/** Newest replies a brief without a summary quotes from. */
const REPLIES_READ = 12;

/**
 * What a handoff reads from its source (§9): whether it can be handed off, and its code and
 * brief, taken at the same moment. `handoff.ts` makes the new session from them.
 */

const BUSY = new Set(["running", "waiting"]);
const NOT_STARTED = new Set(["created", "queued", "starting"]);
const TITLE_MAX = 200;
/** Writing a checkpoint stages the whole worktree; a big one can take a while. */
const SETTLE_TIMEOUT_MS = 120_000;
/** Root-thread items the utility model's transcript is made from (the newest of them). */
const TRANSCRIPT_ITEMS = 600;

export interface HandoffDeps {
  repo: SessionRepo;
  projects: ProjectService;
  /** The source's runner: it holds the source's checkpoints, and the new session runs there. */
  runner: RunnerPort;
  /** Writes the brief's summary (§7.4); without it the brief quotes the source's last reply. */
  utility?: Pick<UtilityService, "handoffSummary">;
}

/**
 * Why `source` can't be handed off right now, or null when it can (§9). A handoff needs an agent
 * session on a git branch that has had a turn, with no turn running or still to start. Unlike a
 * fork it needs neither `capabilities.fork` nor a resume token: the conversation isn't copied.
 * The work up to an `earlier` turn can be handed off while a later one runs.
 */
export function handoffBlocker(
  source: Session,
  turns: number,
  earlier = false,
): ServiceError | null {
  if (source.role !== "agent") {
    return badRequest("Only agent sessions can be handed off", "fork_unsupported");
  }
  if (source.status === "waiting" && !earlier) {
    return conflict(
      "Answer what the session is waiting on (an approval, a question or its plan) before handing it off",
      "turn_running",
    );
  }
  if (BUSY.has(source.status) && !earlier) {
    return conflict("Wait for the running turn to finish before handing off", "turn_running");
  }
  if (NOT_STARTED.has(source.status)) {
    return conflict("The session hasn't started yet", "not_started");
  }
  if (!source.branch) {
    return badRequest(
      "Only sessions that work on a git branch can be handed off",
      "fork_unsupported",
    );
  }
  if (turns === 0) {
    return conflict("The session has no work to hand off yet", "nothing_to_hand_off");
  }
  return null;
}

/** `<source title> (to <provider>)`, kept within the title limit. */
export function handoffTitle(source: Session, providerName: string): string {
  const suffix = ` (to ${providerName})`;
  const base = (source.title ?? source.purpose).trim();
  return base.length + suffix.length <= TITLE_MAX
    ? `${base}${suffix}`
    : `${base.slice(0, TITLE_MAX - suffix.length).trimEnd()}${suffix}`;
}

/** What a handoff starts from: the source, and the earlier turn it names, if any. */
export interface HandoffFrom {
  source: Session;
  project: Project;
  /** How many turns the source had. */
  turns: number;
  earlier: (SourceTurn & { checkpoint: number }) | null;
}

export function handoffFrom(deps: HandoffDeps, sourceId: string, turnId?: string): HandoffFrom {
  const { repo } = deps;
  const source = repo.get(sourceId);
  const turns = movesOf(repo, source);
  const never = handoffBlocker(source, turns, true);
  if (never) throw never;
  const at = turnId ? sourceTurn(repo, source, turnId, "hand off from") : null;
  const earlier =
    at && !at.latest ? { ...at, checkpoint: sourceCheckpoint(repo, source, at.turn.id) } : null;
  const blocker = handoffBlocker(source, turns, earlier !== null);
  if (blocker) throw blocker;
  return { source, project: handoffProject(deps.projects, source), turns, earlier };
}

/** The code and the brief of a handoff, taken at the same moment (`planHandoff`). */
export async function handoffWork(
  deps: HandoffDeps,
  { source, project, turns, earlier }: HandoffFrom,
  note?: string,
  edited?: string,
  askedBy?: StartedBy["kind"],
): Promise<{ source: Session; checkpoint: number | null; brief: string }> {
  const { repo, runner } = deps;
  const upTo = earlier?.turn;
  const { checkpoints } = await runner
    .request(
      { name: "checkpoint.list", cwd: project.path, sessionId: source.id, settled: true },
      SETTLE_TIMEOUT_MS,
    )
    .catch((error: unknown) => {
      throw toServiceError(error);
    });
  const checkpoint = earlier
    ? confirmedCheckpoint(
        earlier.checkpoint,
        checkpoints.map((c) => c.index),
      )
    : (checkpoints.at(-1)?.index ?? null);
  const requests = repo
    .rootItems(source, ["user_message"], undefined, upTo)
    .flatMap((i) => (i.kind === "user_message" ? [i] : []));
  const folder = source.worktreePath ?? source.cwd;
  const summary = edited
    ? null
    : await summaryOf(
        deps,
        handoffTranscript(
          repo.rootItems(
            source,
            ["user_message", "assistant_message", "tool_call"],
            TRANSCRIPT_ITEMS,
            upTo,
          ),
          folder,
          // The task leads the transcript even when the newest items no longer reach back to it.
          requests[0],
        ),
        folder,
        source.projectId,
      );

  const now = repo.get(source.id);
  if (!earlier) {
    const late = handoffBlocker(now, movesOf(repo, now));
    if (late) throw late;
    if (movesOf(repo, now) !== turns) {
      throw sourceChanged("while it was being handed off. Hand it off again.");
    }
  }
  if (edited) return { source: now, checkpoint, brief: trustedBrief(edited, now, requests) };
  // A result recorded after the turn it is handed off from is about later work.
  const result = upTo && (now.result?.at ?? "") > (upTo.completedAt ?? "") ? null : now.result;
  const brief = buildHandoffBrief({
    session: { ...now, result },
    providerName: providerName(runner, now.provider),
    restored: checkpoint !== null,
    afterTurn: earlier?.turnNumber,
    // No turn ran since they were read (checked above), so the source's messages are the same.
    requests,
    replies: replies(repo, now, upTo),
    todos: latestTodos(repo, now, upTo),
    lastTurn: upTo ?? lastRootTurn(repo, now),
    edits: repo.fileEdits(now, upTo),
    summary,
    note,
    askedBy,
  });
  return { source: now, checkpoint, brief };
}

/**
 * The user's edited brief, keeping the rule that issue text is data, not instructions, when the
 * work may carry some: it is the one part of a brief an edit can't take out.
 */
function trustedBrief(brief: string, session: Session, requests: ItemOf<"user_message">[]): string {
  return quotesUntrustedInput({ session, requests }) && !brief.includes(UNTRUSTED_INPUT)
    ? `${UNTRUSTED_INPUT}\n\n${brief}`
    : brief;
}

async function summaryOf(
  deps: HandoffDeps,
  transcript: string,
  folder: string,
  projectId: string | null,
): Promise<string | null> {
  return (
    (await deps.utility?.handoffSummary(transcript, folder, projectId).catch(() => null)) ?? null
  );
}

export const sourceChanged = (when: string) =>
  conflict(`The session ran a turn or was rolled back ${when}`, "source_changed");

/** The source's project, unless it is archived. */
function handoffProject(projects: ProjectService, source: Session): Project {
  if (!source.projectId) {
    throw badRequest("Only agent sessions can be handed off", "fork_unsupported");
  }
  const project = projects.get(source.projectId);
  if (project.archivedAt) throw badRequest("The project is archived", "project_archived");
  requireGitRepo(project);
  return project;
}

function providerName(runner: RunnerPort, id: string): string {
  return runner.providers().find((p) => p.id === id)?.displayName ?? id;
}

function replies(repo: SessionRepo, session: Session, upTo?: Turn): string[] {
  return repo
    .rootItems(session, ["assistant_message"], REPLIES_READ, upTo)
    .flatMap((item) => (item.kind === "assistant_message" ? [item.text] : []));
}

function latestTodos(repo: SessionRepo, session: Session, upTo?: Turn) {
  const [item] = repo.rootItems(session, ["todo_list"], 1, upTo);
  return item?.kind === "todo_list" ? item : null;
}

function lastRootTurn(repo: SessionRepo, session: Session) {
  const id = turnLine(repo, session).at(-1);
  return id ? repo.turn(session.id, id) : null;
}

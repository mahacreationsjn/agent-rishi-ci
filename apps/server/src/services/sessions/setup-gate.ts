import { createHash } from "node:crypto";
import type {
  InboxItem,
  OsSandbox,
  Project,
  RunnerCommandResult,
  Session,
} from "@agent-rishi/contracts";
import type { InboxService } from "../inbox-service";
import { readProjectConfig } from "../projects/project-config";
import type { RunnerPort } from "../runner-port";
import { setupFailureNote } from "./setup-failure";

/**
 * Setup commands a person has seen (§9 setup scripts, #390). New worktrees branch from the
 * freshly fetched default branch and run that copy's `.agent-rishi/project.json` setup, so a merged
 * change to it would run on this computer without anyone reading it first. The setup in the
 * project folder (the user's own checkout) counts as seen, and so does a list the user allowed.
 * The runner holds anything else (`workspace.prepare` `seenSetups` / `heldSetup`), and the first
 * worktree that finds a new list asks the user once, in the inbox.
 */

type Prepared = RunnerCommandResult<"workspace.prepare">;
type HeldSetup = NonNullable<Prepared["heldSetup"]>;

/** What `workspace.prepare` sends as `seenSetups`: the project folder's own setup. */
export function seenSetups(project: Pick<Project, "path">): string[][] {
  return [readProjectConfig(project.path)?.setup ?? []];
}

/** The setup of a worktree that is made again: the project's, but never for a team session. */
export function restoredSetup(session: Session, project: Pick<Project, "path">) {
  return {
    setupCommands: [],
    ...(session.team?.permissions ? { runProjectSetup: false } : {}),
    seenSetups: seenSetups(project),
  };
}

/** The inbox item asking about one command list: one per project and list, so it asks once. */
export function setupChangeId(projectId: string, commands: readonly string[]): string {
  const digest = createHash("sha256").update(JSON.stringify(commands)).digest("hex");
  return `inbox:setup-change:${projectId}:${digest.slice(0, 16)}`;
}

export interface SetupGateDeps {
  inbox: Pick<InboxService, "find" | "put">;
  runner: RunnerPort;
  timeoutMs: number;
  /** The OS sandbox allowed setup runs in, when the project has one (`agentSandbox`). */
  sandbox?: (project: Project) => { sandbox?: OsSandbox };
}

/**
 * The note for the agent's first input once a workspace is prepared: a failed setup command
 * (`setupFailureNote`), or project setup the runner held. Held setup the user already allowed
 * runs now, in the prepared workspace. Otherwise the inbox asks the user about it, unless it
 * already did for this list, and the agent is told that setup didn't run.
 */
export async function settleSetup(
  deps: SetupGateDeps,
  session: Session,
  project: Project,
  prepared: Prepared,
): Promise<string | null> {
  const failed = setupFailureNote(prepared.setup);
  const held = prepared.heldSetup;
  if (!held) return failed;
  const id = setupChangeId(project.id, held.commands);
  const asked = deps.inbox.find(id);
  if (asked?.status === "resolved") {
    // Setup stops at the first failing command, as when it all runs at once.
    if (failed) return failed;
    const ran = await deps.runner.request(
      {
        name: "workspace.prepare",
        sessionId: session.id,
        repoPath: project.path,
        strategy: "existing",
        path: prepared.cwd,
        setupCommands: held.commands,
        ...deps.sandbox?.(project),
      },
      deps.timeoutMs,
    );
    return setupFailureNote(ran.setup);
  }
  if (!asked) deps.inbox.put(setupChangeItem(id, session, project, held));
  const why =
    asked?.status === "dismissed"
      ? "the user chose not to run them"
      : "they wait for the user's approval";
  const note = `Setup did not run in this worktree: the setup commands in \`.agent-rishi/project.json\` changed since a person last saw them, and ${why}. Don't run them yourself.`;
  return failed ? `${failed}\n\n${note}` : note;
}

/** `text` as a markdown code span, with a fence longer than any backtick run in it. */
function codeSpan(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const longest = Math.max(0, ...(flat.match(/`+/g) ?? []).map((t) => t.length));
  const fence = "`".repeat(longest + 1);
  const pad = flat.startsWith("`") || flat.endsWith("`") ? " " : "";
  return `${fence}${pad}${flat}${pad}${fence}`;
}

/**
 * The inbox item: "Setup commands changed: run them?", with the commands. It links the commit,
 * which git found, and names no pull request: only the subject says one, and anyone can write
 * another one's number there.
 */
function setupChangeItem(
  id: string,
  session: Session,
  project: Project,
  held: HeldSetup,
): InboxItem {
  const now = new Date().toISOString();
  // A fence longer than any backtick run in the commands, so none can end the code block.
  const ticks = held.commands.flatMap((c) => c.match(/`+/g) ?? []);
  const fence = "`".repeat(Math.max(3, ...ticks.map((t) => t.length + 1)));
  // The subject is anyone's text: shown as code, so no link or emphasis in it renders.
  const github = project.kind === "github" ? project.github : null;
  const hash = `\`${held.commit}\``;
  const linked = github
    ? `[${hash}](https://github.com/${github.owner}/${github.repo}/commit/${held.commit})`
    : hash;
  const commit = held.commit
    ? ` (commit ${linked}${held.subject ? `: ${codeSpan(held.subject)}` : ""})`
    : "";
  const body = [
    `The setup commands in \`.agent-rishi/project.json\` changed${commit} since a person last saw them. New worktrees run them on this computer, so they did not run in the worktree that found them:`,
    `${fence}sh\n${held.commands.join("\n")}\n${fence}`,
    "**Run them** allows this list: new worktrees run it from now on. **Don't run** keeps skipping it without asking again. The setup in your own checkout of the project always runs.",
  ].join("\n\n");
  return {
    id,
    kind: "setup_change",
    status: "open",
    priority: "high",
    notify: "needs_you",
    title: "Setup commands changed: run them?",
    body,
    projectId: project.id,
    sessionId: session.id,
    threadId: session.rootThreadId ?? null,
    itemId: null,
    requestId: null,
    issue: null,
    pr: null,
    automationRunId: null,
    createdAt: now,
    updatedAt: now,
    resolvedAt: null,
    resolution: null,
  };
}

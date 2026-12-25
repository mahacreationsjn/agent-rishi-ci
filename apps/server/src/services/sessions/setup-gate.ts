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

/**
 * What `workspace.prepare` sends as `seenSetups`: the project folder's own setup, unless an agent
 * cloned the project and nobody allowed its commands yet (`askAboutClone`).
 */
export function seenSetups(
  inbox: Pick<InboxService, "find">,
  project: Pick<Project, "id" | "path">,
): string[][] {
  const setup = readProjectConfig(project.path)?.setup ?? [];
  const asked = inbox.find(newSetupId(project.id, setup));
  return asked && asked.status !== "resolved" ? [] : [setup];
}

/** The setup of a worktree that is made again: the project's, but never for a team session. */
export function restoredSetup(
  inbox: Pick<InboxService, "find">,
  session: Session,
  project: Pick<Project, "id" | "path">,
) {
  return {
    setupCommands: [],
    ...(session.team?.permissions ? { runProjectSetup: false } : {}),
    seenSetups: seenSetups(inbox, project),
  };
}

/** A repository an agent cloned as a project: ask about its setup commands before any runs. */
export function askAboutClone(inbox: Pick<InboxService, "put">, project: Project): void {
  const commands = readProjectConfig(project.path)?.setup ?? [];
  if (commands.length === 0) return;
  inbox.put(setupItem(newSetupId(project.id, commands), project, null, { commands }));
}

/** The inbox item asking about one command list: one per project and list, so it asks once. */
export function setupChangeId(projectId: string, commands: readonly string[]): string {
  return `inbox:setup-change:${projectId}:${digestOf(commands)}`;
}

const newSetupId = (projectId: string, commands: readonly string[]) =>
  `inbox:setup-new:${projectId}:${digestOf(commands)}`;

const digestOf = (commands: readonly string[]) =>
  createHash("sha256").update(JSON.stringify(commands)).digest("hex");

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
  const cloned = deps.inbox.find(newSetupId(project.id, held.commands));
  const id = cloned?.id ?? setupChangeId(project.id, held.commands);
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
  if (!asked) deps.inbox.put(setupItem(id, project, session, held));
  const why =
    asked?.status === "dismissed"
      ? "the user chose not to run them"
      : "they wait for the user's approval";
  const note = `Setup did not run in this worktree: ${cloned ? "nobody has looked at" : "a person hasn't seen the latest"} setup commands in \`.agent-rishi/project.json\` yet, and ${why}. Don't run them yourself.`;
  return failed ? `${failed}\n\n${note}` : note;
}

/**
 * Commands with the characters that show as nothing, or turn the text around, written out
 * (`\u{202E}`): what the user reads is what would run.
 */
function plainly(command: string): string {
  return command.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) =>
    c === "\n" ? c : `\\u{${c.codePointAt(0)?.toString(16).toUpperCase()}}`,
  );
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
function setupItem(
  id: string,
  project: Project,
  session: Session | null,
  held: Pick<HeldSetup, "commands"> & Partial<HeldSetup>,
): InboxItem {
  const shown = held.commands.map(plainly);
  const odd = shown.some((c, i) => c !== held.commands[i]);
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
  // A runner in a sandbox reports it, and it stands in a link here.
  const commit =
    held.commit && /^[0-9a-f]{7,64}$/i.test(held.commit)
      ? ` (commit ${linked}${held.subject ? `: ${codeSpan(held.subject)}` : ""})`
      : "";
  const body = [
    session
      ? `The setup commands in \`.agent-rishi/project.json\` changed${commit} since a person last saw them. New worktrees run them on this computer, so they did not run in the worktree that found them:`
      : "An agent cloned this repository as a project. New worktrees run its setup commands from `.agent-rishi/project.json` on this computer, so they wait until you have read them:",
    `${fence}sh\n${shown.join("\n")}\n${fence}`,
    ...(odd
      ? [
          "They hold invisible characters, written out above as `\\u{…}`. Ordinary commands have none.",
        ]
      : []),
    "**Run them** allows this list: new worktrees run it from now on. **Don't run** keeps skipping it without asking again.",
  ].join("\n\n");
  return {
    id,
    kind: "setup_change",
    status: "open",
    priority: "high",
    notify: "needs_you",
    title: session
      ? "Setup commands changed: run them?"
      : `Setup commands of ${project.name}: run them?`,
    body,
    projectId: project.id,
    sessionId: session?.id ?? null,
    threadId: session?.rootThreadId ?? null,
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

import {
  type FollowupSuggestion,
  READ_ALOUD_FULL_MAX_CHARS,
  READ_ALOUD_SUMMARY_MAX_CHARS,
  type Session,
  type Settings,
  type SpeechSummaryResponse,
  speechExcerpt,
} from "@agent-rishi/contracts";
import {
  OneShotFailed,
  type OneShotPort,
  type OneShotResult,
  type UtilityUsage,
} from "./one-shot-port";
import { UtilityPauses } from "./utility-pauses";

export * from "./one-shot-port";

/** Context handed to utility jobs about a finished turn. */
export interface TurnContext {
  session: Session;
  /** The turn's final assistant message, if any. */
  finalMessage: string | null;
  /** The first user message of the session, when known. */
  firstMessage?: string | null;
  /** Files the turn changed, when known. */
  changedFiles?: string[];
}

/**
 * Small side jobs on the utility model (§7.4): session titles, follow-up suggestions when the
 * agent did not call `suggest_followups` (§7.5), and read-aloud summaries (§11.3). Jobs return
 * null for "nothing to add" and never throw: a failing side job must not break a session.
 */
export interface UtilityService {
  sessionTitle(ctx: TurnContext): Promise<string | null>;
  suggestFollowups(ctx: TurnContext): Promise<FollowupSuggestion[] | null>;
  /**
   * What read-aloud speaks for a final message (§11.3), following `voice.readAloud.content`:
   * a TL;DR of at most two short sentences, or the whole cleaned message. Never long in
   * summary mode: without a model answer it is the message's first sentence or two.
   */
  speechSummary(text: string): Promise<SpeechSummaryResponse>;
  /**
   * Where a session's work got to, for the brief of a handoff (§9), from a compact transcript
   * of it; null when the job is off or no model answered.
   */
  handoffSummary(
    transcript: string,
    folder?: string,
    projectId?: string | null,
  ): Promise<string | null>;
  /**
   * A one-shot answer from the utility model for a server-side job, such as the software
   * factory's "Identify type" step; null when no model answered. `projectId`: the project the
   * job is for, whose budgets it counts towards.
   */
  complete(
    job: string,
    system: string,
    prompt: string,
    projectId?: string | null,
  ): Promise<string | null>;
}

/** A `UtilityService` that never calls a model (tests, no providers). */
export class NoopUtilityService implements UtilityService {
  async sessionTitle(): Promise<string | null> {
    return null;
  }
  async suggestFollowups(): Promise<FollowupSuggestion[] | null> {
    return null;
  }
  async speechSummary(text: string): Promise<SpeechSummaryResponse> {
    return { text: shortSpeech(plainSpeech(text)), source: "plain" };
  }
  async handoffSummary(): Promise<string | null> {
    return null;
  }
  async complete(): Promise<string | null> {
    return null;
  }
}

/** The summary-mode fallback: the first sentence or two, within the TL;DR cap. */
export function shortSpeech(plain: string): string {
  return speechExcerpt(plain, READ_ALOUD_SUMMARY_MAX_CHARS, 2);
}

const SPEECH_SOURCE_MAX = 60_000;

/** Strip code blocks and markdown so text reads naturally aloud (§11.3). */
export function plainSpeech(given: string): string {
  // Far more than is ever read out. The text is an agent's, so it can be anything: every part of a
  // pattern below is short, or a long run of brackets would be read again from each of them.
  const text = given.length > SPEECH_SOURCE_MAX ? given.slice(0, SPEECH_SOURCE_MAX) : given;
  return text
    .split("```")
    .filter((_, i) => i % 2 === 0)
    .join(" ")
    .replace(/`([^`\n]{0,500})`/g, "$1")
    .replace(/!\[[^\][]{0,500}\]\([^()\n]{0,1000}\)/g, " ")
    .replace(/\[([^\][]{0,500})\]\([^()\n]{0,1000}\)/g, "$1")
    .replace(/^#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]{0,40}[-*+][ \t]+/gm, "")
    .replace(/[*_~>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const PREFERENCE = ["claude", "codex", "opencode", "antigravity"];
/** Each call starts a whole agent conversation, so only jobs somebody waits for fall back to it. */
const COSTLY = "antigravity";
const TIMEOUT_MS = 60_000;
/** Read-aloud waits on the summary, so it gets less time than the other jobs. */
const SPEECH_TIMEOUT_MS = 30_000;

const TLDR_SYSTEM = [
  "You write the spoken TL;DR of a coding agent's final message. It is read aloud by a text-to-speech voice, so the listener cannot skim.",
  "Reply with at most two short sentences, under 200 characters in total.",
  "Say what was done and whether anything needs the user (a decision, a review, a failure). If nothing needs them, don't mention it.",
  "Plain spoken English only: no markdown, code, file paths, lists, numbers of lines or preamble such as 'Summary:'.",
].join(" ");

/** A handoff waits on its brief, so the summary gets less time than the other jobs. */
const HANDOFF_TIMEOUT_MS = 45_000;

const HANDOFF_SYSTEM = [
  "You brief a coding agent that takes over another agent's unfinished work in the same repository. It can't see the transcript below, only your summary and the code.",
  "Reply with at most 12 short Markdown bullet lines: what the task is, what was done (and how), decisions and constraints that came up, what remains, and known problems or failing checks.",
  "Be concrete: name files, commands and errors. Don't invent anything the transcript doesn't show. You have no part in that work: leave out what you know or are told about your own folder, git state, tools or memory, and what you couldn't check. No preamble and no closing remarks.",
].join(" ");

/** Server-side warnings for utility jobs, shown whatever the debug setting (stderr). */
function defaultWarn(message: string): void {
  console.warn(`[agent-rishi] ${new Date().toISOString()} ${message}`);
}

/**
 * The real `UtilityService`: a one-shot, tool-less call on a small model (§7.4). The provider
 * comes from settings (`auto` = Claude, Codex, OpenCode, then Antigravity CLI); when the chosen provider
 * fails, the others are tried. Each job can be switched off in settings. A choice that keeps
 * failing is left alone for a while by the jobs nobody waits for, and tried last by the rest
 * (`utility-pauses.ts`).
 */
export class ProviderUtilityService implements UtilityService {
  constructor(
    private readonly deps: {
      settings: () => Settings;
      oneShot: OneShotPort;
      /** Utility failures: always visible (the server log), since they change what users get. */
      warn?: (message: string) => void;
      /**
       * Why the model profile doesn't allow a candidate for the utility model, or null when it
       * does (`docs/foundation.md` §5). `model` undefined is the CLI's own utility default,
       * which it doesn't name, so it is allowed only when the profile allows every model of
       * that CLI. Absent: allow all.
       */
      refusal?: (providerId: string, model: string | undefined) => string | null;
      /**
       * The utility model's routing list (`docs/foundation.md` §6), as the candidates to try in
       * order, each with its model (undefined: the CLI's own utility default); the choices it
       * passes over are logged once. Null or absent: an empty list, so the configured
       * provider, then Claude, Codex and OpenCode, as before.
       */
      routes?: () => {
        candidates: Array<{ provider: string; model?: string }>;
        skipped: string[];
      } | null;
      /**
       * Why a spent budget stops a candidate's small job for this project, or null when none
       * does: the job then skips that candidate, as when it can't run one-shots. Absent: none.
       */
      held?: (
        providerId: string,
        model: string | undefined,
        projectId: string | null,
      ) => string | null;
      /** Puts what a job used into the usage ledger (§7.4). Absent: nothing is recorded. */
      record?: (usage: UtilityUsage) => void;
      now?: () => number;
    },
  ) {
    this.pauses = new UtilityPauses(deps.now ?? Date.now);
  }

  private readonly pauses: UtilityPauses;

  /** Set while no provider can run one-shots, so that is reported once, not on every job. */
  private reportedNoProvider = false;

  private warn(message: string): void {
    (this.deps.warn ?? defaultWarn)(message);
  }

  async sessionTitle(ctx: TurnContext): Promise<string | null> {
    if (!this.deps.settings().utilityModel.jobs.sessionTitles) return null;
    const source = ctx.firstMessage ?? ctx.finalMessage;
    if (!source) return null;
    const out = await this.run(
      "session title",
      "Write a title of 3 to 6 words for a coding session that starts with the request below. Reply with the title only: no quotes, no trailing punctuation.",
      `Request:\n${clip(source, 4_000)}`,
      { background: true, projectId: ctx.session.projectId },
    );
    const title = out
      ?.split("\n")[0]
      ?.replace(/^["'#\s]+|["'.\s]+$/g, "")
      .slice(0, 80);
    return title ? title : null;
  }

  async suggestFollowups(ctx: TurnContext): Promise<FollowupSuggestion[] | null> {
    if (!this.deps.settings().utilityModel.jobs.followups || !ctx.finalMessage) return null;
    const files = ctx.changedFiles?.length ? `\nFiles changed: ${ctx.changedFiles.join(", ")}` : "";
    const out = await this.run(
      "follow-ups",
      "You suggest what a developer might ask a coding agent next. Reply with 2 to 4 short prompts, one per line, written as the developer would type them. No numbering, no quotes, nothing else.",
      `The agent's final message:\n${clip(ctx.finalMessage, 6_000)}${files}`,
      { background: true, projectId: ctx.session.projectId },
    );
    const lines = (out ?? "")
      .split("\n")
      .map((l) =>
        l
          .replace(/^\s*(?:[-*\d.)]+\s*)?/, "")
          .replace(/^["']|["']$/g, "")
          .trim(),
      )
      .filter((l) => l.length > 0 && l.length <= 300)
      .slice(0, 4);
    return lines.length >= 2 ? lines.map((prompt) => ({ prompt })) : null;
  }

  async speechSummary(text: string): Promise<SpeechSummaryResponse> {
    const plain = plainSpeech(text);
    if (this.deps.settings().voice.readAloud.content === "full") {
      return { text: speechExcerpt(plain, READ_ALOUD_FULL_MAX_CHARS), source: "plain" };
    }
    if (plain.length <= READ_ALOUD_SUMMARY_MAX_CHARS) return { text: plain, source: "plain" };
    const out = await this.run("read-aloud TL;DR", TLDR_SYSTEM, clip(plain, 12_000), {
      timeoutMs: SPEECH_TIMEOUT_MS,
    });
    const tldr = out ? plainSpeech(out) : "";
    if (tldr) return { text: shortSpeech(tldr), source: "utility" };
    this.warn("utility: read-aloud TL;DR unavailable, speaking the message's first sentences");
    return { text: shortSpeech(plain), source: "plain" };
  }

  /** `folder`: the worktree the work is in. */
  async handoffSummary(
    transcript: string,
    folder?: string,
    projectId: string | null = null,
  ): Promise<string | null> {
    if (!this.deps.settings().utilityModel.jobs.handoffSummaries || !transcript.trim()) return null;
    // A CLI tells its model about the empty folder it runs in, which then read as the work's.
    const where = `The work is ${folder ? `in the git worktree \`${folder}\`` : "in a git worktree"}. What you were told about your own environment (its folder, whether that is a git repository) is not about it.`;
    const prompt = `Transcript:\n${transcript}\n\n(End of the transcript.) ${where}`;
    const out = await this.run("handoff summary", HANDOFF_SYSTEM, prompt, {
      timeoutMs: HANDOFF_TIMEOUT_MS,
      projectId,
    });
    // Only work in a git repository is handed off.
    const lines = out?.split("\n").filter((l) => !/\bnot (?:in |inside )?a git repo/i.test(l));
    return lines?.join("\n").trim().slice(0, 4_000) || null;
  }

  complete(
    job: string,
    system: string,
    prompt: string,
    projectId: string | null = null,
  ): Promise<string | null> {
    return this.run(job, system, prompt, { projectId });
  }

  /**
   * One-shot on the configured provider, falling back to the next; null on failure. What each
   * attempt used is recorded, a failed one's too; a candidate a spent budget stops is skipped.
   */
  private async run(
    job: string,
    system: string,
    prompt: string,
    opts: { timeoutMs?: number; background?: boolean; projectId?: string | null } = {},
  ): Promise<string | null> {
    const projectId = opts.projectId ?? null;
    const { utilityModel } = this.deps.settings();
    const available = this.deps.oneShot.available();
    const chosen = utilityModel.provider === "auto" ? null : utilityModel.provider;
    const routes = this.deps.routes?.() ?? null;
    if (routes) for (const why of routes.skipped) this.warn(`utility: ${job} skips ${why}`);
    // The routing list in its order, else the configured provider, then the preference.
    const attempts: Array<{ provider: string; model?: string }> = routes
      ? routes.candidates.filter((c) => available.includes(c.provider))
      : [chosen, ...PREFERENCE.filter((id) => id !== COSTLY || !opts.background)]
          .filter(
            (id, i, all): id is string => !!id && available.includes(id) && all.indexOf(id) === i,
          )
          .map((provider) => ({
            provider,
            model: provider === chosen ? (utilityModel.model ?? undefined) : undefined,
          }));
    if (attempts.length === 0) {
      if (!this.reportedNoProvider) {
        this.warn(
          `utility: no provider can run the utility model (runner lists: ${available.join(", ") || "none"})`,
        );
      }
      this.reportedNoProvider = true;
      return null;
    }
    this.reportedNoProvider = false;
    // One that keeps failing (signed out, at its limit) is left alone by the jobs nobody waits
    // for, and tried last by the others, which would wait for it to fail again first.
    const paused = (c: { provider: string; model?: string }) =>
      this.pauses.paused(c.provider, c.model);
    const order = [
      ...attempts.filter((c) => !paused(c)),
      ...(opts.background ? [] : attempts.filter(paused)),
    ];
    for (const { provider: providerId, model } of order) {
      const refused = this.deps.refusal?.(providerId, model);
      if (refused) {
        this.warn(`utility: ${job} skips ${providerId}: ${refused}`);
        continue;
      }
      const held = this.deps.held?.(providerId, model, projectId);
      if (held) {
        this.warn(`utility: ${job} skips ${providerId}: ${held}`);
        continue;
      }
      try {
        const answer = await this.deps.oneShot.oneShot(providerId, {
          prompt,
          system,
          model,
          timeoutMs: opts.timeoutMs ?? TIMEOUT_MS,
        });
        this.recordUsage(job, providerId, model, projectId, answer, false);
        this.pauses.worked(providerId, model);
        const text = answer.text.trim();
        if (text) return text;
        this.warn(`utility: ${job} on ${providerId} returned nothing`);
      } catch (error) {
        if (error instanceof OneShotFailed) {
          this.recordUsage(job, providerId, model, projectId, error.result, true);
        }
        const minutes = this.pauses.failed(providerId, model);
        const pause = minutes
          ? ` (titles and follow-ups leave it alone for ${minutes} minutes)`
          : "";
        this.warn(
          `utility: ${job} on ${providerId} failed: ${error instanceof Error ? error.message : String(error)}${pause}`,
        );
      }
    }
    return null;
  }

  /** Puts what a job used into the ledger; nothing when its CLI reported no counts. */
  private recordUsage(
    job: string,
    provider: string,
    asked: string | undefined,
    projectId: string | null,
    answer: OneShotResult,
    failed: boolean,
  ): void {
    if (!answer.usage || !this.deps.record) return;
    const model = answer.model || asked || "default";
    try {
      this.deps.record({
        job,
        provider,
        model,
        usage: answer.usage,
        projectId,
        ...(failed ? { failed } : {}),
      });
    } catch (error) {
      // A side job never breaks a session, not even when its usage can't be written.
      this.warn(`utility: ${job} usage not recorded: ${String(error)}`);
    }
  }
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

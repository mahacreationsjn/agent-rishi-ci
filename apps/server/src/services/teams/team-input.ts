import type {
  Connection,
  ExactModel,
  InputSize,
  ProviderInfo,
  ReportContext,
  Session,
  TeamReport,
  Turn,
} from "@agent-rishi/contracts";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { Db } from "../../db/client";
import { items, sessions } from "../../db/schema";
import type { RouteTarget } from "../models/routing";
import { plainName } from "./exact-model";

/** Whether a role's input fits its model, and what became of it (`docs/research-quality-design.md` §5). */

/**
 * Text of this many bytes counts as one token. Measured with Claude: 3.1 for Telugu, 3.7 for
 * English, so the count is on the high side for both.
 */
const BYTES_PER_TOKEN = 3;
/**
 * What an agent CLI fills of the context before it sees the prompt: its instructions and tools.
 * Measured: 38,000 tokens for Claude Code, 35,000 for OpenCode.
 */
const CLI_TOKENS = 40_000;
/** The least that counts as left, as a share of the window: a small one still takes a short task. */
const LEAST_LEFT = 0.1;
/** The share of what is left that a prompt may fill. The rest is for reading and answering. */
const PROMPT_SHARE = 0.5;
/** How many of a source's latest sessions are looked at for its model's window. */
const LOOK_BACK = 200;

export const tokensOf = (text: string) => Math.ceil(Buffer.byteLength(text) / BYTES_PER_TOKEN);

/** Why a prompt is too big for its model, as the run's reason, or null. */
export function inputTooLarge(
  { tokens, window }: InputSize,
  inputs: TeamReport[],
  background: readonly { text: string }[] = [],
): string | null {
  if (window === null) return null;
  const most = Math.floor(Math.max(window - CLI_TOKENS, window * LEAST_LEFT) * PROMPT_SHARE);
  if (tokens <= most) return null;
  const sizes = new Map<string, number>();
  for (const { stepId, fields } of inputs) {
    sizes.set(stepId, (sizes.get(stepId) ?? 0) + tokensOf(JSON.stringify(fields)));
  }
  if (background.length) sizes.set("background files", tokensOf(JSON.stringify(background)));
  const each = [...sizes].map(([step, size]) => `${step}=${size}`).join(",");
  return `input_too_large:${tokens}:${most}:${each}`;
}

/**
 * How many tokens a model takes, or null when nothing says so: from the role's file, the
 * connection's or the CLI's list, or what the latest session on that very model reported.
 */
export function contextWindow(
  target: RouteTarget,
  exact: Pick<ExactModel, "context"> | undefined,
  deps: {
    db: Db;
    connections: readonly Pick<Connection, "id" | "models">[];
    providers: readonly Pick<ProviderInfo, "id" | "models">[];
  },
): number | null {
  const { provider, model, connectionId } = target;
  if (exact?.context) return exact.context;
  if (!model) return null;
  if (connectionId) {
    const models = deps.connections.find(({ id }) => id === connectionId)?.models;
    const limits = models?.find(({ id }) => id === model)?.limits;
    if (limits) return limits.context;
  }
  const listed = deps.providers.find(({ id }) => id === provider)?.models ?? [];
  const entry = connectionId ? undefined : listed.find(({ id }) => id === model);
  if (entry?.contextWindow) return entry.contextWindow;
  const names = new Set([model, entry?.resolvedId ?? model].map(plainName));
  const latest = deps.db
    .select({ model: sessions.model, connectionId: sessions.connectionId, usage: sessions.usage })
    .from(sessions)
    .where(eq(sessions.provider, provider))
    .orderBy(desc(sessions.updatedAt))
    .limit(LOOK_BACK)
    .all()
    .find(
      (s) =>
        s.usage?.contextWindow &&
        (s.connectionId ?? null) === connectionId &&
        names.has(plainName(s.model ?? "")),
    );
  return latest?.usage?.contextWindow ?? null;
}

/** The agent CLIs that say when they compact a conversation. */
const SAY_SO = new Set(["claude", "codex", "opencode", "fake"]);

/** `input`: what the session was given is what the compaction cost it. */
export type Compaction = ReportContext["compacted"] | "input";

/**
 * What a compaction cost a role's first turn. The context was full of what the role was given and
 * what it had read itself until then: when the first was more, that is what it lost. One that came
 * after the answer cost it nothing.
 */
export function compactionOf(
  db: Db,
  { id, provider }: Pick<Session, "id" | "provider">,
  turn: Pick<Turn, "id" | "threadId">,
): Compaction {
  if (!SAY_SO.has(provider)) return "unknown";
  const seen = db
    .select({ data: items.data })
    .from(items)
    .where(
      and(
        eq(items.sessionId, id),
        eq(items.turnId, turn.id),
        eq(items.threadId, turn.threadId),
        inArray(items.kind, ["user_message", "tool_call", "notice", "assistant_message"]),
      ),
    )
    .orderBy(asc(items.position))
    .all();
  let given = 0;
  let read = 0;
  let lost: Compaction = "no";
  let answered: Compaction = "no";
  for (const { data } of seen) {
    if (data.kind === "user_message") given += Buffer.byteLength(data.input.text);
    else if (data.kind === "tool_call") {
      read += data.output?.totalBytes ?? Buffer.byteLength(data.output?.text ?? "");
    } else if (data.kind === "notice" && data.code === "context_compacted") {
      if (lost === "no") lost = given > read ? "input" : "reading";
    } else if (data.kind === "assistant_message") answered = lost;
  }
  return answered;
}

/** What the owner should know of a report's context; null when all was well. */
export function contextLine({ window, compacted }: ReportContext): string | null {
  const said = [
    window === null
      ? "Its input's size wasn't checked: nothing says how much this model takes."
      : null,
    compacted === "reading"
      ? "Its context was compacted while it worked, so it may have lost part of what it read."
      : null,
    compacted === "unknown" ? "Whether its context was compacted isn't known." : null,
  ].filter(Boolean);
  return said.length ? said.join(" ") : null;
}

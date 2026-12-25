import { z } from "zod";

/**
 * Policy action kinds (`docs/foundation.md` §7): what a tool does that always needs the owner's
 * own approval, at every permission level (Full included). Never approved by Agent Rishi's
 * policy, a project manager, or an earlier "allow for this session": each call is the owner's,
 * once.
 */
export const ActionKind = z.enum([
  /** Pays, transfers, buys or refunds. Agents never move money themselves. */
  "money",
  /** Email, chat or social messages to people. */
  "outbound-message",
  /** Posting content, releasing, publishing packages. */
  "publish",
  /** Changing a running service or server. */
  "deploy",
  /** Using a Vault item outside its grant. */
  "secret-use",
  /** Deleting data that can't be recovered. */
  "destructive",
]);
export type ActionKind = z.infer<typeof ActionKind>;

/** How people read a kind. */
export const ACTION_KIND_LABELS: Record<ActionKind, string> = {
  money: "money",
  "outbound-message": "outbound message",
  publish: "publish",
  deploy: "deploy",
  "secret-use": "secret use",
  destructive: "destructive",
};

/** Agent Rishi's own MCP server: its tools are Agent Rishi's, never given a kind by a rule. */
export const OWN_MCP_SERVER = "agent-rishi";

/** A rule's tool that stands for every tool of its server. */
export const EVERY_TOOL = "*";

/**
 * The owner's declaration that an MCP tool does an action of a kind: a server as the agent CLI
 * names it, and one of its tools (or `*`, every tool of it). Names match exactly, case included.
 */
export const ToolKindRule = z.strictObject({
  server: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .refine((s) => s !== OWN_MCP_SERVER, "Agent Rishi's own tools can't be given a kind"),
  tool: z.string().trim().min(1).max(200),
  kind: ActionKind,
});
export type ToolKindRule = z.infer<typeof ToolKindRule>;

/** The rules as saved: at most 500, each server and tool once. */
export const ToolKindRules = z
  .array(ToolKindRule)
  .max(500)
  .refine(
    (rules) => new Set(rules.map((r) => `${r.server}\n${r.tool}`)).size === rules.length,
    "Each server and tool can have one kind",
  );

/**
 * One change to the owner's declarations, applied by the server to the list as it is stored
 * (`POST /api/settings/tool-kinds`), so two editors never save over each other and entries
 * the loose reading leaves out are kept.
 */
export const ToolKindChange = z.union([
  z.strictObject({ add: ToolKindRule }),
  z.strictObject({
    remove: z.strictObject({ server: z.string().min(1), tool: z.string().min(1) }),
  }),
]);
export type ToolKindChange = z.infer<typeof ToolKindChange>;

/**
 * The stored list with one change made (`ToolKindChange`): an addition appended, a removal of
 * every stored entry for that server and tool. Other entries, malformed ones included, are kept
 * as they are. Throws on an addition already declared, or past the limit.
 */
export function changeToolKinds(stored: readonly unknown[], change: ToolKindChange): unknown[] {
  if ("remove" in change) {
    const { server, tool } = change.remove;
    return stored.filter((entry) => {
      const parsed = ToolKindRule.safeParse(entry);
      return !(parsed.success && parsed.data.server === server && parsed.data.tool === tool);
    });
  }
  const rules = toolKindRules(stored);
  const { server, tool } = change.add;
  if (rules.some((r) => r.server === server && r.tool === tool)) {
    throw new ToolKindChangeError("tool_kind_exists", `${server}: ${tool} already has a kind`);
  }
  if (rules.length >= 500) {
    throw new ToolKindChangeError("invalid_tool_kinds", "At most 500 declarations");
  }
  return [...stored, change.add];
}

export class ToolKindChangeError extends Error {
  constructor(
    readonly code: "tool_kind_exists" | "invalid_tool_kinds",
    message: string,
  ) {
    super(message);
  }
}

/**
 * The rules as stored (`settings.policy.toolKinds`): the entries that parse, in order, the
 * first for each server and tool. A bad entry is left out on its own, so it can't reset the
 * settings; a settings change is checked strictly (`ToolKindRules`) before it is saved.
 */
export function toolKindRules(stored: readonly unknown[]): ToolKindRule[] {
  const out: ToolKindRule[] = [];
  const seen = new Set<string>();
  for (const entry of stored) {
    const parsed = ToolKindRule.safeParse(entry);
    if (!parsed.success) continue;
    const key = `${parsed.data.server}\n${parsed.data.tool}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed.data);
  }
  return out.slice(0, 500);
}

/**
 * The kind of a call to `tool` of `server`, or null: a rule for that tool, else the server's
 * `*` rule. Agent Rishi's own server never has one.
 */
export function toolKindOf(
  rules: readonly ToolKindRule[],
  server: string,
  tool: string,
): ActionKind | null {
  if (server === OWN_MCP_SERVER) return null;
  const exact = rules.find((r) => r.server === server && r.tool === tool);
  if (exact) return exact.kind;
  return rules.find((r) => r.server === server && r.tool === EVERY_TOOL)?.kind ?? null;
}

/**
 * The kind of a tool a CLI names by joining server and tool (`mcp__<server>__<tool>` for
 * Claude Code), or null. Matched against each rule's own server, so a server whose name has the
 * separator in it is still found: a rule for the tool wins over a server's `*`, and between
 * servers that both fit, the longer name. The joined name can't tell `team`'s tool
 * `mail__send` from `team__mail`'s `send`, so a server's `*` also covers the servers named
 * `<server>__…`: it asks more, never less. Agent Rishi's own server has no rules, so its tools
 * never have a kind.
 */
const cliToolName = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, "_");

/**
 * A server's name as Claude Code writes it. For a connector of the claude.ai account it also joins
 * runs of `_` and drops those at the ends (`claude.ai Gmail (2)` becomes `claude_ai_Gmail_2`).
 */
function cliName(server: string): string {
  const name = cliToolName(server);
  return server.startsWith("claude.ai ") ? name.replace(/_+/g, "_").replace(/^_|_$/g, "") : name;
}

export function qualifiedToolKind(
  rules: readonly ToolKindRule[],
  name: string,
  { prefix = "mcp__", separator = "__" }: { prefix?: string; separator?: string } = {},
): { kind: ActionKind; server: string; tool: string } | null {
  if (!name.startsWith(prefix)) return null;
  let exact: ToolKindRule | undefined;
  let every: ToolKindRule | undefined;
  for (const rule of rules) {
    // Claude Code writes a server's name with `_` for what isn't a letter, digit, `_` or `-`.
    const head = `${prefix}${cliName(rule.server)}${separator}`;
    if (rule.server === OWN_MCP_SERVER || !name.startsWith(head) || name.length === head.length) {
      continue;
    }
    const tool = name.slice(head.length);
    if (
      cliToolName(rule.tool) === cliToolName(tool) &&
      (!exact || rule.server.length > exact.server.length)
    )
      exact = rule;
    if (rule.tool === EVERY_TOOL && (!every || rule.server.length > every.server.length)) {
      every = rule;
    }
  }
  const rule = exact ?? every;
  if (!rule) return null;
  return {
    kind: rule.kind,
    server: rule.server,
    tool: name.slice(`${prefix}${cliName(rule.server)}${separator}`.length),
  };
}

/**
 * A short fingerprint of a set of rules (FNV-1a, 64 bits, over their JSON): what a runner and
 * the server compare to tell whether the runner has the current ones.
 */
export function toolKindsDigest(rules: readonly ToolKindRule[]): string {
  const text = JSON.stringify(rules.map((r) => [r.server, r.tool, r.kind]));
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= BigInt(text.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

/** Why an approval of this kind is the owner's alone, as an approval card says it. */
export function kindReason(kind: ActionKind, server: string, tool: string): string {
  const label = ACTION_KIND_LABELS[kind];
  const article = /^[aeiou]/.test(label) ? "an" : "a";
  return `${server}: ${tool} is ${article} ${label} action. Only you can approve it, one call at a time.`;
}

import {
  type ActionKind,
  type ApprovalAction,
  type AutonomyLevel,
  kindReason,
  NO_PLAN_REASON,
  type SessionOptions,
  type ToolKindRule,
  toolKindOf,
} from "@agent-rishi/contracts";
import {
  asksAtEveryLevel,
  mostSevere,
  refusedReadOnly,
  touchesAgentRishi,
} from "../policy/assessment";
import { knownShell } from "../policy/known-shell";
import { OWN_TOOLS_ONLY } from "../policy/own-tools";
import { resolveAgainst } from "../policy/paths";
import { readOnlyCommandDenial } from "../policy/read-only";
import {
  classifyCommand,
  classifyFetch,
  classifyGlob,
  classifyRead,
  classifyWrite,
  type RiskAssessment,
  type RiskContext,
} from "../policy/risk";
import { ROLE_ADVICE } from "../policy/role-advice";
import { classifySearch } from "../policy/searches";
import { workdirRisk } from "../policy/workdir";
import { stableJson } from "../util/stable-json";
import { str } from "../util/text";
import type { AcpAgentSpec } from "./extensions";
import {
  type AcpToolState,
  commandOf,
  hasTarget,
  isServersTool,
  mcpOf,
  pathsOf,
  reportedMcp,
  saysCommand,
  searchFilters,
  workdirOf,
} from "./items";
import { isOthersTool } from "./others-tool";

/** What Agent Rishi does with one `session/request_permission`. */
export type AcpPolicyDecision =
  | { kind: "allow" }
  | { kind: "deny"; message: string }
  | {
      kind: "ask";
      action: ApprovalAction;
      reason: string;
      /** A tool the owner declared (§7): only the owner approves it, one call at a time. */
      actionKind?: ActionKind;
      /** Nothing says what is approved, so an approval covers this one call. */
      onceOnly?: true;
    };

const ALLOW: AcpPolicyDecision = { kind: "allow" };

/** The policy for a session's options: its level, worktree, role and MCP servers. */
export function policyFor(
  opts: SessionOptions,
  spec?: Pick<AcpAgentSpec, "shell" | "extensions">,
): AcpPolicy {
  const shell = spec ? (spec.shell?.() ?? knownShell({ ...process.env, ...opts.env })) : undefined;
  // It says which server an MCP call goes to (Gemini CLI, Antigravity CLI).
  const saysWhose = spec?.extensions?.saysWhose ?? Boolean(spec?.extensions?.toolCall);
  return new AcpPolicy(
    opts.autonomy,
    {
      cwd: opts.cwd,
      extraRoots: opts.additionalDirectories,
      ...(opts.agentRishiHome ? { agentRishiHome: opts.agentRishiHome } : {}),
      ...(opts.artifactsDir ? { artifactsDir: opts.artifactsDir } : {}),
      ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
      ...(shell ? { shell } : {}),
    },
    opts.readOnly ?? false,
    trustedServers(opts),
    opts.mcpServers.map((s) => s.name),
    opts.toolKinds ?? [],
    opts.ownToolsOnly ? { saysWhose } : undefined,
  );
}

/** Agent Rishi's own MCP servers, whose tools run without asking. */
export function trustedServers(opts: Pick<SessionOptions, "mcpServers">): string[] {
  return opts.mcpServers.filter((s) => s.transport === "http" && s.trusted).map((s) => s.name);
}

/** Kinds of tool call that change files. */
export const WRITE_KINDS = new Set(["edit", "delete", "move"]);

/**
 * Agent Rishi's approval policy for an ACP agent (§11.2). The agent asks before the tool calls its
 * own rules gate (`session/request_permission`); this decides each ask with the same classifier
 * and levels as the other providers, so a level change applies from the next ask:
 * - read_only (or a read-only role) -> edits refused, commands only when read-only
 * - supervised -> every edit and command goes to the user, plus anything risky
 * - auto       -> only risky calls go to the user
 * - full       -> only writes outside the worktree go to the user
 * While planning, edits and writing commands are refused at every level. Tools of Agent Rishi's
 * own (trusted) MCP servers never ask; other MCP and unknown tools ask under supervised and while
 * planning, and are refused for read-only sessions. A call that doesn't say what it does asks at
 * every level.
 */
export class AcpPolicy {
  private readonly sessionAllow = new Set<string>();
  /** Plan mode: no edits or writing commands at any level. */
  planning = false;

  constructor(
    private autonomy: AutonomyLevel,
    private readonly ctx: RiskContext,
    /** Read-only sessions (orchestrator, PMs). */
    private readonly readOnly = false,
    /** Names of MCP servers whose tools run without asking (Agent Rishi's own). */
    private readonly trustedServers: readonly string[] = [],
    /** Names of every MCP server the session has, to recognise MCP tool calls. */
    private readonly mcpServers: readonly string[] = [],
    /** The owner's declarations of what MCP tools do (§7). */
    private toolKinds: readonly ToolKindRule[] = [],
    /** Other servers' tools are refused (`SessionOptions.ownToolsOnly`, `isOthersTool`). */
    private readonly ownToolsOnly?: { saysWhose: boolean },
  ) {}

  /** Replace the declared tool kinds; the next ask uses them. */
  setToolKinds(rules: readonly ToolKindRule[]): void {
    this.toolKinds = rules;
  }

  /**
   * The kind the owner declared for a call, from the server and tool the agent itself reports
   * (`AcpToolState.mcp`, its vendor fields): never from a name or title the model wrote.
   */
  kindOf(call: AcpToolState): { kind: ActionKind; server: string; tool: string } | null {
    if (typeof call.kind === "string" && call.kind !== "" && call.kind !== "other") return null;
    const mcp = call.mcp;
    const kind = mcp ? toolKindOf(this.toolKinds, mcp.server, mcp.tool) : null;
    return mcp && kind ? { kind, ...mcp } : null;
  }

  get level(): AutonomyLevel {
    return this.autonomy;
  }

  get isReadOnly(): boolean {
    return this.readOnly || this.autonomy === "read_only";
  }

  setAutonomy(level: AutonomyLevel): void {
    this.autonomy = level;
    if (level === "read_only") this.sessionAllow.clear();
  }

  decide(call: AcpToolState): AcpPolicyDecision {
    // Only calls of kind `other` can be MCP calls (`mcpOf`): a command or an edit is judged
    // as one, whatever the agent titled it.
    const mcp = mcpOf(call, this.mcpServers);
    // Trusted, and named on the card, only by what the agent itself reports (its vendor fields, its
    // tool name): the model writes the arguments and the title.
    if (isServersTool(call, this.trustedServers)) return ALLOW;
    if (this.ownToolsOnly && isOthersTool(call, this.ownToolsOnly.saysWhose)) {
      return { kind: "deny", message: OWN_TOOLS_ONLY };
    }
    const reported = reportedMcp(call, this.mcpServers);
    // A tool the owner declared (§7) asks the owner at every level, whatever was allowed
    // before; a read-only session refuses it, as any MCP tool.
    const declared = this.kindOf(call);
    if (declared) {
      if (this.isReadOnly) {
        return { kind: "deny", message: this.refusal("this tool is not allowed") };
      }
      return {
        kind: "ask",
        action: "tool",
        reason: kindReason(declared.kind, declared.server, declared.tool),
        actionKind: declared.kind,
      };
    }
    if (!this.isReadOnly && !this.planning && this.sessionAllow.has(this.key(call))) return ALLOW;
    if (call.unidentified)
      return this.unidentified("tool", "The agent didn't say what this tool does");
    const kind = typeof call.kind === "string" ? call.kind : "other";
    if (kind === "execute") return this.shell(call);
    if (WRITE_KINDS.has(kind)) return this.edit(call);
    if (kind === "read") {
      const paths = pathsOf(call, this.ctx.cwd);
      if (!paths.length)
        return this.unidentified("other", "The agent didn't say which file it reads");
      return this.gate(this.firstRisk(paths, classifyRead), undefined, true);
    }
    if (kind === "search") return this.gate(this.search(call), undefined, true);
    if (kind === "fetch") {
      const url = str(call.rawInput, "url");
      return url
        ? this.gate(classifyFetch(url, this.ctx))
        : this.unknown("network", "The agent asks to use the web");
    }
    // Thinking names no file and runs nothing: a call that does either is another tool.
    if (kind === "think" && !hasTarget(call, this.ctx.cwd)) return ALLOW;
    if (kind === "switch_mode") {
      if (this.isReadOnly) return { kind: "deny", message: "This session cannot change its mode." };
      // Leaving plan mode is the plan approval: the user decides it at every level.
      if (this.planning) {
        return {
          kind: "ask",
          action: "plan",
          reason: NO_PLAN_REASON,
        };
      }
      return this.unknown("other", "The agent asks to change its mode");
    }
    return this.unknown(
      mcp ? "tool" : "other",
      reported
        ? `The agent asks to run ${reported.server}: ${reported.tool}`
        : "The agent asks before this tool",
    );
  }

  /** Remember an `allow_session` decision: commands (in their folder) and paths match exactly. */
  allowForSession(call: AcpToolState): void {
    // A declared tool is approved one call at a time (§7).
    if (this.kindOf(call) || !this.rememberable(call)) return;
    this.sessionAllow.add(this.key(call));
  }

  /** Whether the call says enough for a later one to be told apart from it. */
  rememberable(call: AcpToolState): boolean {
    if (call.unidentified || call.cwdUnclear) return false;
    const kind = typeof call.kind === "string" ? call.kind : "other";
    if (kind === "execute") return saysCommand(call);
    if (WRITE_KINDS.has(kind) || kind === "read") return pathsOf(call, this.ctx.cwd).length > 0;
    return (
      call.rawInput !== undefined ||
      reportedMcp(call, this.mcpServers) !== undefined ||
      pathsOf(call, this.ctx.cwd).length > 0
    );
  }

  /** What a search would read: its folder and its filters. */
  private search(call: AcpToolState): RiskAssessment {
    const globs = searchFilters(call);
    const paths = pathsOf(call, this.ctx.cwd);
    const pattern = str(call.rawInput, "pattern") ?? str(call.rawInput, "query") ?? "";
    return mostSevere(
      (paths.length ? paths : [undefined]).flatMap((path) => [
        classifySearch({ path, globs }, this.ctx),
        // The pattern of a search for names.
        classifyGlob(pattern, path, this.ctx),
      ]),
    );
  }

  private shell(call: AcpToolState): AcpPolicyDecision {
    if (!saysCommand(call)) {
      return this.unidentified("command", "The agent didn't say which command it runs");
    }
    if (call.cwdUnclear) {
      return this.unidentified("command", "Which folder this command runs in isn't clear");
    }
    const command = commandOf(call);
    const dir = workdirOf(call, this.ctx.cwd);
    // The folder first (#613), so an ordinary risk Full allows can't hide a run outside the worktree.
    const risk = mostSevere([
      workdirRisk([command], dir, this.ctx),
      classifyCommand(command, { ...this.ctx, dir }),
    ]);
    if (this.isReadOnly || this.planning) {
      if (touchesAgentRishi(risk) && this.isReadOnly) return this.credentialsDenial();
      if (this.isReadOnly && risk.risky && refusedReadOnly(risk)) {
        return { kind: "deny", message: this.refusal(risk.reason) };
      }
      // Agent sessions (read-only level, or planning) may run the project's checks; roles may not.
      const reason = readOnlyCommandDenial(command, {
        allowChecks: !this.readOnly,
        shell: this.ctx.shell,
        platform: this.ctx.platform,
        dir: resolveAgainst(dir ?? this.ctx.cwd, this.ctx),
      });
      if (reason) return { kind: "deny", message: this.refusal(reason) };
      if (this.isReadOnly) return ALLOW;
    }
    return this.gate(risk, "command");
  }

  private edit(call: AcpToolState): AcpPolicyDecision {
    if (this.isReadOnly || this.planning) {
      return {
        kind: "deny",
        message: this.planning
          ? "Plan mode: no edits until the plan is approved. Present the plan instead."
          : this.readOnly
            ? `This session is read-only: it cannot edit files. ${ROLE_ADVICE}`
            : "This session has read-only permissions: it cannot edit files, commit or push. Report what you found instead.",
      };
    }
    const paths = pathsOf(call, this.ctx.cwd);
    if (!paths.length) return this.unknown("file_change", "The agent didn't say which file");
    return this.gate(this.firstRisk(paths, classifyWrite), "file_change");
  }

  /** A call that doesn't say what it does: refused when read-only, else asked at every level. */
  private unidentified(action: ApprovalAction, reason: string): AcpPolicyDecision {
    if (this.isReadOnly) return { kind: "deny", message: this.refusal(reason) };
    return { kind: "ask", action, reason, onceOnly: true };
  }

  /**
   * An ask Agent Rishi can't judge: refused when read-only, asked while planning and under
   * supervised, else allowed.
   */
  private unknown(action: ApprovalAction, reason: string): AcpPolicyDecision {
    if (this.isReadOnly) {
      return { kind: "deny", message: this.refusal("this tool is not allowed") };
    }
    if (this.planning || this.autonomy === "supervised" || action === "file_change") {
      return { kind: "ask", action, reason };
    }
    return ALLOW;
  }

  private refusal(why: string): string {
    const advice = this.readOnly && !this.planning ? ` ${ROLE_ADVICE}` : "";
    return `${this.readOnlyPrefix()}: ${why}.${advice}`;
  }

  private readOnlyPrefix(): string {
    if (this.planning && !this.isReadOnly) return "Plan mode";
    return this.readOnly ? "This session is read-only" : "This session has read-only permissions";
  }

  private credentialsDenial(): AcpPolicyDecision {
    return {
      kind: "deny",
      message: this.readOnly
        ? `This session is read-only: Agent Rishi's own home and credential files are off limits. ${ROLE_ADVICE}`
        : "This session has read-only permissions: Agent Rishi's own home and credential files are off limits. Report what you found instead.",
    };
  }

  private firstRisk(
    targets: readonly string[],
    classify: (target: string, ctx: RiskContext) => RiskAssessment,
  ): RiskAssessment {
    return mostSevere(targets.map((target) => classify(target, this.ctx)));
  }

  /** The level's gate, the same as the other providers'. */
  private gate(
    risk: RiskAssessment,
    supervisedAction?: ApprovalAction,
    alwaysRisky = false,
  ): AcpPolicyDecision {
    const agentRishi = touchesAgentRishi(risk);
    if (agentRishi && this.isReadOnly) return this.credentialsDenial();
    if (this.autonomy === "supervised") {
      if (risk.risky) return { kind: "ask", action: risk.action, reason: risk.reason };
      if (supervisedAction) {
        return {
          kind: "ask",
          action: supervisedAction,
          reason: "Supervised mode: every edit and command needs approval",
        };
      }
      return ALLOW;
    }
    if (!risk.risky) return ALLOW;
    const always = alwaysRisky || asksAtEveryLevel(risk);
    if (this.autonomy === "full" && risk.action !== "outside_worktree" && !always) return ALLOW;
    return { kind: "ask", action: risk.action, reason: risk.reason };
  }

  private key(call: AcpToolState): string {
    const kind = typeof call.kind === "string" ? call.kind : "other";
    if (kind === "execute") {
      return `execute:${workdirOf(call, this.ctx.cwd)}\n${commandOf(call)}`;
    }
    if (WRITE_KINDS.has(kind) || kind === "read") {
      return `${kind}:${call.name ?? ""}:${pathsOf(call, this.ctx.cwd).sort().join("\n")}`;
    }
    // The tool the agent reports and all its arguments say what was approved; the title is the
    // model's, and counts only where there are none.
    const mcp = reportedMcp(call, this.mcpServers);
    const tool = mcp ? stableJson([mcp.server, mcp.tool]) : (call.name ?? "");
    const given = call.rawInput ?? [call.title ?? "", call.content ?? [], call.locations ?? []];
    return `${kind}:${tool}:${stableJson(given)}`;
  }
}

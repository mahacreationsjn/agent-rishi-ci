import {
  type ActionKind,
  type ApprovalAction,
  type AutonomyLevel,
  kindReason,
  qualifiedToolKind,
  type ToolKindRule,
} from "@agent-rishi/contracts";
import type { PermissionMode } from "@anthropic-ai/claude-agent-sdk";
import { asksAtEveryLevel, touchesAgentRishi } from "../policy/assessment";
import { OWN_TOOLS_ONLY } from "../policy/own-tools";
import { isInNotes, resolveAgainst } from "../policy/paths";
import { readOnlyCommandDenial } from "../policy/read-only";
import type { RiskContext } from "../policy/risk";
import { ROLE_ADVICE } from "../policy/role-advice";
import { str } from "../util/text";
import {
  assessClaudeTool,
  COMMAND_TOOLS,
  defaultApprovalAction,
  EDIT_TOOLS,
  editPath,
  isUnknownTool,
  PLAN_TOOL,
  QUESTION_TOOL,
  shellOf,
} from "./tools";

const FINISH_PLAN = "Finish the plan and present it with ExitPlanMode; once the user approves it";

/** The decision for one tool call. */
export type Gate =
  | { ask: false }
  | {
      ask: true;
      action: ApprovalAction;
      reason: string;
      /** A tool the owner declared (§7): only the owner approves it, one call at a time. */
      kind?: ActionKind;
    };

/**
 * Native permission mode per autonomy level (§11.2):
 * - read_only  -> `default`; edits and writing commands are denied by the PreToolUse hook
 *                 (`ClaudePolicy.denial`), so they never reach a prompt
 * - supervised -> `default`, and every edit/command is forced to ask via a PreToolUse hook
 * - auto       -> `acceptEdits`, plus the risky-action classifier
 * - full       -> `bypassPermissions`, asking only for writes outside the worktree (the OS
 *                 temp directory counts as inside, except for secrets files there)
 * Plan mode overrides all of them with `plan`. Agent Rishi's own credential files ask at every
 * level and are refused for read-only sessions (`../policy/agent-rishi-home`).
 */
export function permissionModeFor(autonomy: AutonomyLevel, planMode: boolean): PermissionMode {
  if (planMode) return "plan";
  if (autonomy === "read_only" || autonomy === "supervised") return "default";
  if (autonomy === "auto") return "acceptEdits";
  return "bypassPermissions";
}

/**
 * Agent Rishi's approval policy for Claude tool calls. `gate()` runs in a PreToolUse hook (so it
 * sees every call, including ones Claude would auto-allow) and again in `canUseTool`.
 * Hook `ask` decisions route the call to `canUseTool` in every permission mode.
 */
export class ClaudePolicy {
  private readonly sessionAllow = new Set<string>();
  /** `allow_session` decisions on calls that touched Agent Rishi's own credentials (`credentialKey`). */
  private readonly credentialAllow = new Set<string>();
  /** Plan mode: edits outside Claude's notes and writing commands are refused. */
  private planning = false;
  /** The owner's declarations of what MCP tools do (§7). */
  private toolKinds: readonly ToolKindRule[] = [];

  constructor(
    private autonomy: AutonomyLevel,
    private readonly ctx: RiskContext,
    /** Read-only sessions (orchestrator, PMs): edits and writing commands are denied. */
    private readonly readOnly = false,
    /** Agent Rishi's own MCP servers, by name: their tools run without asking. */
    private readonly trustedServers: readonly string[] = [],
    /** Other MCP servers' tools are refused (`SessionOptions.ownToolsOnly`). */
    private readonly ownToolsOnly = false,
  ) {}

  /** A tool of an MCP server that isn't Agent Rishi's: nothing says what it changes. */
  private isForeignMcp(toolName: string): boolean {
    return (
      toolName.startsWith("mcp__") &&
      !this.trustedServers.some((server) => toolName.startsWith(`mcp__${server}__`))
    );
  }

  get level(): AutonomyLevel {
    return this.autonomy;
  }

  /**
   * True while edits and writing commands are refused: a read-only role (orchestrator, PMs),
   * or the `read_only` permission level, which can change live with `setAutonomy`.
   */
  get isReadOnly(): boolean {
    return this.readOnly || this.autonomy === "read_only";
  }

  /** Replace the declared tool kinds; the next `gate()` uses them. */
  setToolKinds(rules: readonly ToolKindRule[]): void {
    this.toolKinds = rules;
  }

  /**
   * The kind the owner declared for an MCP tool, or null. Matched on the whole
   * `mcp__<server>__<tool>` name, so a server whose name has `__` in it is found too.
   */
  kindOf(toolName: string): { kind: ActionKind; server: string; tool: string } | null {
    return qualifiedToolKind(this.toolKinds, toolName);
  }

  /** Switch the level; the next `gate()` uses it. `allow_session` decisions are kept. */
  setAutonomy(level: AutonomyLevel): void {
    this.autonomy = level;
  }

  /**
   * Plan mode on or off. Claude's `plan` mode hands file edits to `canUseTool`, which Auto and
   * Full would approve, so Agent Rishi refuses them itself while the agent plans.
   */
  setPlanning(on: boolean): void {
    this.planning = on;
  }

  /**
   * Why a call is refused outright (read-only sessions, plan mode, another server's tool in a
   * session nobody watches), or undefined. `dir` is the
   * shell's current directory, as for `gate`.
   */
  denial(toolName: string, input: Record<string, unknown>, dir?: string): string | undefined {
    if (this.ownToolsOnly && this.isForeignMcp(toolName)) return OWN_TOOLS_ONLY;
    if (this.isReadOnly && touchesAgentRishi(this.assess(toolName, input, dir))) {
      return this.readOnly
        ? `This session is read-only: Agent Rishi's own home and credential files are off limits. ${ROLE_ADVICE}`
        : "This session has read-only permissions: Agent Rishi's own home and credential files are off limits. Report what you found instead.";
    }
    // A planning agent writes its plan into Claude's notes folders, at every level (the
    // `read_only` level included). Read-only roles (orchestrator, PMs) never plan.
    if (this.planning && !this.readOnly && this.isNotesEdit(toolName, input)) return undefined;
    if (!this.isReadOnly) return this.planning ? this.planDenial(toolName, input) : undefined;
    if (this.isForeignMcp(toolName) || isUnknownTool(toolName)) {
      return this.readOnly
        ? `This session is read-only: this tool is not allowed. ${ROLE_ADVICE}`
        : "This session has read-only permissions: this tool is not allowed. Report what you found instead.";
    }
    if (EDIT_TOOLS.has(toolName)) {
      return this.readOnly
        ? `This session is read-only: it cannot edit files. ${ROLE_ADVICE}`
        : "This session has read-only permissions: it cannot edit files, commit or push. Report what you found instead.";
    }
    if (COMMAND_TOOLS.has(toolName)) {
      // Agent sessions at `read_only` may run the project's checks; read-only roles may not.
      const reason = readOnlyCommandDenial(str(input, "command") ?? "", {
        allowChecks: !this.readOnly,
        shell: shellOf(toolName),
        platform: this.ctx.platform,
      });
      if (!reason) return undefined;
      return `This session is read-only: ${reason}.${this.readOnly ? ` ${ROLE_ADVICE}` : ""}`;
    }
    return undefined;
  }

  /**
   * Plan mode refusals at every level: edits (the plan file in Claude's notes folders was let
   * through by `denial`) and shell commands outside the read-only allowlist (checks may run).
   */
  private planDenial(toolName: string, input: Record<string, unknown>): string | undefined {
    if (EDIT_TOOLS.has(toolName)) {
      return `Plan mode: don't edit files yet. ${FINISH_PLAN}, you can implement it.`;
    }
    if (isUnknownTool(toolName)) {
      return `Plan mode: don't use ${toolName} yet. ${FINISH_PLAN}, you can.`;
    }
    if (COMMAND_TOOLS.has(toolName)) {
      const reason = readOnlyCommandDenial(str(input, "command") ?? "", {
        allowChecks: true,
        shell: shellOf(toolName),
        platform: this.ctx.platform,
      });
      return reason ? `Plan mode: ${reason}. ${FINISH_PLAN}, you can run it.` : undefined;
    }
    return undefined;
  }

  /** An edit tool writing inside Claude's notes folders (its plans folder, auto-memory). */
  private isNotesEdit(toolName: string, input: Record<string, unknown>): boolean {
    if (!EDIT_TOOLS.has(toolName)) return false;
    const target = editPath(input, toolName);
    return target !== "" && isInNotes(target, this.ctx);
  }

  /**
   * Decide one tool call. `dir` is the shell's current directory as Claude reports it (an
   * earlier `cd` persists between Bash calls); relative paths resolve from it.
   */
  gate(toolName: string, input: Record<string, unknown>, dir?: string): Gate {
    if (toolName === QUESTION_TOOL) {
      return { ask: true, action: "other", reason: "The agent is asking a question" };
    }
    if (toolName === PLAN_TOOL) {
      return { ask: true, action: "plan", reason: "The agent finished planning" };
    }
    // A tool the owner declared (§7) asks the owner at every level, Full included, whatever
    // was allowed for the session before.
    const declared = this.kindOf(toolName);
    if (declared) {
      return {
        ask: true,
        action: "tool",
        reason: kindReason(declared.kind, declared.server, declared.tool),
        kind: declared.kind,
      };
    }
    const risk = this.assess(toolName, input, dir);
    // Agent Rishi's own credentials are covered only by an approval given for them, in the same
    // directory: approving `cat runner/runner.json` in the worktree, or the whole Read tool,
    // doesn't approve reading the runner's token after a `cd` into Agent Rishi's home.
    const remembered = touchesAgentRishi(risk)
      ? this.credentialAllow.has(this.credentialKey(toolName, input, dir))
      : this.sessionAllow.has(this.key(toolName, input, dir));
    if (remembered) return { ask: false };
    if (this.planning && this.isForeignMcp(toolName)) {
      return { ask: true, action: "tool", reason: "Plan mode: this tool may change things" };
    }
    if (this.autonomy === "supervised") {
      if (risk.risky) return { ask: true, action: risk.action, reason: risk.reason };
      if (COMMAND_TOOLS.has(toolName) || EDIT_TOOLS.has(toolName)) {
        return {
          ask: true,
          action: defaultApprovalAction(toolName),
          reason: "Supervised mode: every edit and command needs approval",
        };
      }
      return { ask: false };
    }
    if (!risk.risky) return { ask: false };
    if (this.autonomy === "full" && risk.action !== "outside_worktree" && !asksAtEveryLevel(risk)) {
      return { ask: false };
    }
    return { ask: true, action: risk.action, reason: risk.reason };
  }

  private assess(toolName: string, input: Record<string, unknown>, dir?: string) {
    return assessClaudeTool(toolName, input, dir ? { ...this.ctx, dir } : this.ctx);
  }

  /**
   * Whether a `canUseTool` call (Claude's own permission prompt) needs the user. In supervised
   * mode everything Claude asks about goes to the user; otherwise only gated calls do.
   */
  needsUser(toolName: string, input: Record<string, unknown>, dir?: string): Gate {
    const gate = this.gate(toolName, input, dir);
    if (gate.ask || this.autonomy !== "supervised") return gate;
    if (this.sessionAllow.has(this.key(toolName, input, dir))) return gate;
    return {
      ask: true,
      action: defaultApprovalAction(toolName),
      reason: "Claude asked for permission",
    };
  }

  /**
   * Remember an `allow_session` decision. Commands and edits match exactly; others by name. A
   * call that touches Agent Rishi's own credentials is remembered only as itself, in `dir`.
   */
  allowForSession(toolName: string, input: Record<string, unknown>, dir?: string): void {
    // A declared tool is approved one call at a time (§7).
    if (this.kindOf(toolName)) return;
    this.sessionAllow.add(this.key(toolName, input, dir));
    if (touchesAgentRishi(this.assess(toolName, input, dir))) {
      this.credentialAllow.add(this.credentialKey(toolName, input, dir));
    }
  }

  /** What "Always allow" would cover when that is more than the call itself (`key`); for the card. */
  sessionNote(toolName: string): string | undefined {
    if (this.kindOf(toolName) || COMMAND_TOOLS.has(toolName) || EDIT_TOOLS.has(toolName))
      return undefined;
    return `Always allow covers every later ${toolName} call`;
  }

  /** The exact call, in the directory its relative paths resolve from. */
  private credentialKey(toolName: string, input: Record<string, unknown>, dir?: string): string {
    return `${toolName}\n${dir ?? this.ctx.cwd}\n${JSON.stringify(input)}`;
  }

  /** A command is remembered with the directory its relative paths resolve from. */
  private key(toolName: string, input: Record<string, unknown>, dir?: string): string {
    if (COMMAND_TOOLS.has(toolName)) {
      return `${toolName}:${dir ?? this.ctx.cwd}\n${str(input, "command") ?? ""}`;
    }
    if (EDIT_TOOLS.has(toolName)) {
      // The file it writes, wherever the shell stands.
      const target = editPath(input, toolName);
      return `edit:${resolveAgainst(target, dir ? { ...this.ctx, dir } : this.ctx)}`;
    }
    return toolName;
  }
}

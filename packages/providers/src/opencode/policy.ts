import {
  type ActionKind,
  type ApprovalAction,
  type AutonomyLevel,
  EVERY_TOOL,
  kindReason,
  type SessionOptions,
  type ToolKindRule,
} from "@agent-rishi/contracts";
import {
  asksAtEveryLevel,
  mostSevere,
  refusedReadOnly,
  touchesAgentRishi,
} from "../policy/assessment";
import { dialectOf, knownShell } from "../policy/known-shell";
import { OWN_TOOLS_ONLY } from "../policy/own-tools";
import { resolveAgainst } from "../policy/paths";
import { readOnlyCommandDenial } from "../policy/read-only";
import {
  classifyCommand,
  classifyFetch,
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
import { mcpName, mcpPermission, READING_ACTIONS } from "./config";
import type { OcPermissionRequest } from "./protocol";

/** What Agent Rishi does with one OpenCode permission request. */
export type PolicyDecision =
  | { kind: "allow" }
  | { kind: "deny"; message: string }
  | {
      kind: "ask";
      action: ApprovalAction;
      reason: string;
      /** A tool the owner declared (§7): only the owner approves it, one call at a time. */
      actionKind?: ActionKind;
    };

/** A permission request plus the tool call it gates, when known. */
export interface PermissionCall {
  request: OcPermissionRequest;
  toolName?: string;
  toolInput?: Record<string, unknown>;
}

/** OpenCode's tools that write files (their permission action is `edit`). */
export const EDIT_TOOLS = new Set(["edit", "write", "patch"]);

/** Actions whose resources are what an approval covers. */
const PATH_ACTIONS = ["shell", "edit", "external_directory", "read", "webfetch"];

/** The files a tool call names itself. */
const namedFiles = (input: Record<string, unknown> | undefined): string[] =>
  ["path", "filePath", "file_path"].flatMap((key) => str(input, key) || []);

const ALLOW: PolicyDecision = { kind: "allow" };

/**
 * Agent Rishi's approval policy for OpenCode (§11.2). The session's rules make every edit, shell
 * command, path outside the worktree and web fetch ask (`SESSION_PERMISSIONS`); this decides
 * each ask with the same classifier and levels as the other providers:
 * - read_only (or a read-only role) -> edits refused, commands only when read-only
 * - supervised -> every edit and command goes to the user, plus anything risky
 * - auto       -> only risky calls go to the user
 * - full       -> only writes outside the worktree go to the user
 * Asks that come from the user's own OpenCode rules (subagents, skills, MCP tools, `.env`
 * reads) go to the user unless the classifier clears them.
 */
/** What the session's paths and commands are judged against. */
export function riskContext(opts: SessionOptions): RiskContext {
  const shell = knownShell({ ...process.env, ...opts.env });
  return {
    ...(shell ? { shell } : {}),
    cwd: opts.cwd,
    extraRoots: opts.additionalDirectories,
    ...(opts.agentRishiHome ? { agentRishiHome: opts.agentRishiHome } : {}),
    ...(opts.artifactsDir ? { artifactsDir: opts.artifactsDir } : {}),
    ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
  };
}

/** The policy for a session's options. */
export function openCodePolicy(opts: SessionOptions): OpenCodePolicy {
  const { autonomy, readOnly, toolKinds, ownToolsOnly } = opts;
  return new OpenCodePolicy(autonomy, riskContext(opts), readOnly, toolKinds, ownToolsOnly);
}

export class OpenCodePolicy {
  private readonly sessionAllow = new Set<string>();

  constructor(
    private autonomy: AutonomyLevel,
    private ctx: RiskContext,
    /** Read-only sessions (orchestrator, PMs). */
    private readonly readOnly = false,
    /** The owner's declarations of what MCP tools do (§7). */
    private toolKinds: readonly ToolKindRule[] = [],
    /** Other servers' tools are refused (`SessionOptions.ownToolsOnly`). */
    private readonly ownToolsOnly = false,
  ) {}

  /**
   * OpenCode said which shell it ran a command in: the next ones are read as that shell reads
   * them. On Windows nothing else tells (Git Bash, PowerShell or cmd, by its own rules and the
   * user's config), and until then a command is judged in every reading.
   */
  ranIn(program: string | undefined): void {
    if (!program) return;
    const { shell: _before, ...ctx } = this.ctx;
    const shell = dialectOf(program);
    this.ctx = shell ? { ...ctx, shell } : ctx;
  }

  /** Replace the declared tool kinds; the next permission request uses them. */
  setToolKinds(rules: readonly ToolKindRule[]): void {
    this.toolKinds = rules;
  }

  /**
   * The kind the owner declared for a permission request, from the permission name OpenCode
   * itself gives an MCP tool (`<server>_<tool>`, `mcpPermission`): a rule for the tool, else
   * the longest server whose `*` covers it. The name can't tell `team`'s `mail_x` from
   * `team_mail`'s `x`, so a server's `*` covers both: it asks more, never less.
   */
  kindOf(call: PermissionCall): { kind: ActionKind; server: string; tool: string } | null {
    const action = call.request.action;
    let every: ToolKindRule | undefined;
    for (const rule of this.toolKinds) {
      if (rule.tool !== EVERY_TOOL && mcpPermission(rule.server, rule.tool) === action) {
        return { kind: rule.kind, server: rule.server, tool: rule.tool };
      }
      const prefix = `${mcpName(rule.server)}_`;
      if (
        rule.tool === EVERY_TOOL &&
        action.startsWith(prefix) &&
        action.length > prefix.length &&
        (!every || rule.server.length > every.server.length)
      ) {
        every = rule;
      }
    }
    if (!every) return null;
    return {
      kind: every.kind,
      server: every.server,
      tool: action.slice(mcpName(every.server).length + 1),
    };
  }

  get level(): AutonomyLevel {
    return this.autonomy;
  }

  get isReadOnly(): boolean {
    return this.readOnly || this.autonomy === "read_only";
  }

  /** Every tool but OpenCode's reading ones asks, so that the policy can refuse it. */
  get asksEveryTool(): boolean {
    return this.isReadOnly || this.ownToolsOnly;
  }

  /**
   * Switch the level; it applies from the next permission request. Read-only forgets the
   * session's remembered approvals, so switching back later asks again.
   */
  setAutonomy(level: AutonomyLevel): void {
    this.autonomy = level;
    if (level === "read_only") this.sessionAllow.clear();
  }

  decide(call: PermissionCall): PolicyDecision {
    const { request } = call;
    // A tool the owner declared (§7) asks the owner at every level, whatever was allowed
    // before; a read-only session refuses it.
    const declared = this.kindOf(call);
    if (declared) {
      if (this.isReadOnly) {
        return { kind: "deny", message: this.refusal("this tool is not allowed") };
      }
      if (this.ownToolsOnly) return { kind: "deny", message: OWN_TOOLS_ONLY };
      return {
        kind: "ask",
        action: "tool",
        reason: kindReason(declared.kind, declared.server, declared.tool),
        actionKind: declared.kind,
      };
    }
    // A remembered approval never overrides read-only.
    if (!this.isReadOnly && this.sessionAllow.has(this.key(call))) return ALLOW;
    switch (request.action) {
      case "shell":
        return this.shell(call);
      case "edit":
        return this.edit(request.resources);
      case "external_directory":
        // Writes there are decided by the `edit` ask that follows, which carries the diff. The
        // request names the folder only, so the call's own file is judged as well.
        return this.gate(
          mostSevere([
            this.firstRisk(request.resources.map(dirOf), classifyRead),
            this.firstRisk(namedFiles(call.toolInput), classifyRead),
          ]),
          undefined,
          true,
        );
      case "webfetch":
        return this.gate(this.firstRisk(request.resources, classifyFetch));
      case "read":
        return this.gate(
          this.firstRisk([...request.resources, ...namedFiles(call.toolInput)], classifyRead),
          undefined,
          true,
        );
      case "grep":
        return this.gate(this.search(call.toolInput), undefined, true);
      default:
        // An MCP tool nobody declared, or a tool of the repository's own (`.opencode/tool`): it may
        // change things.
        if (this.isReadOnly && !READING_ACTIONS.includes(request.action)) {
          return { kind: "deny", message: this.refusal("this tool is not allowed") };
        }
        if (this.ownToolsOnly && !READING_ACTIONS.includes(request.action)) {
          return { kind: "deny", message: OWN_TOOLS_ONLY };
        }
        return {
          kind: "ask",
          action: "tool",
          reason: `OpenCode asks before ${request.action}`,
        };
    }
  }

  /** What a content search reads. Its request names the pattern, the call its folder and filter. */
  private search(input: Record<string, unknown> | undefined): RiskAssessment {
    return classifySearch(
      { path: str(input, "path"), globs: [str(input, "include"), str(input, "glob")] },
      this.ctx,
    );
  }

  /**
   * Whether an approval can be remembered: a tool's own request often names nothing (`*`), so
   * without the call's arguments it would cover any.
   */
  rememberable(call: PermissionCall): boolean {
    return PATH_ACTIONS.includes(call.request.action) || call.toolInput !== undefined;
  }

  /** Remember an `allow_session` decision: commands (in their directory) and paths match exactly. */
  allowForSession(call: PermissionCall): void {
    // A declared tool is approved one call at a time (§7).
    if (this.kindOf(call) || !this.rememberable(call)) return;
    this.sessionAllow.add(this.key(call));
  }

  private shell(call: PermissionCall): PolicyDecision {
    const command = commandOf(call);
    const dir = this.workdir(call);
    // The folder first (#613), so an ordinary risk Full allows can't hide a run outside the worktree.
    const risk = mostSevere([
      workdirRisk([command], dir, this.ctx),
      classifyCommand(command, { ...this.ctx, dir }),
    ]);
    if (this.isReadOnly) {
      if (touchesAgentRishi(risk)) return this.credentialsDenial();
      // What every level asks about (an agent CLI's login) and secrets files aren't for a
      // read-only session.
      if (risk.risky && refusedReadOnly(risk)) {
        return { kind: "deny", message: this.refusal(risk.reason) };
      }
      // Agent sessions at `read_only` may run the project's checks; read-only roles may not.
      const reason = readOnlyCommandDenial(command, {
        allowChecks: !this.readOnly,
        shell: this.ctx.shell,
        platform: this.ctx.platform,
        dir,
      });
      return reason ? { kind: "deny", message: this.refusal(reason) } : ALLOW;
    }
    return this.gate(risk, "command");
  }

  private refusal(why: string): string {
    return `This session is read-only: ${why}.${this.readOnly ? ` ${ROLE_ADVICE}` : ""}`;
  }

  /** Read-only sessions never touch Agent Rishi's own credential files. */
  private credentialsDenial(): PolicyDecision {
    return {
      kind: "deny",
      message: this.readOnly
        ? `This session is read-only: Agent Rishi's own home and credential files are off limits. ${ROLE_ADVICE}`
        : "This session has read-only permissions: Agent Rishi's own home and credential files are off limits. Report what you found instead.",
    };
  }

  private edit(paths: readonly string[]): PolicyDecision {
    if (this.isReadOnly) {
      return {
        kind: "deny",
        message: this.readOnly
          ? `This session is read-only: it cannot edit files. ${ROLE_ADVICE}`
          : "This session has read-only permissions: it cannot edit files, commit or push. Report what you found instead.",
      };
    }
    return this.gate(this.firstRisk(paths, classifyWrite), "file_change");
  }

  /** The verdict for every target: Agent Rishi's own credentials first, then the first risky one. */
  private firstRisk(
    targets: readonly string[],
    classify: (target: string, ctx: RiskContext) => RiskAssessment,
  ): RiskAssessment {
    return mostSevere(targets.map((target) => classify(target, this.ctx)));
  }

  /**
   * The level's gate (the same as Claude's): edits and commands (`supervisedAction`) always
   * ask in supervised mode; `alwaysRisky` asks for flagged calls even at full autonomy
   * (secrets reads). Agent Rishi's own credential files ask at every level and are refused for
   * read-only sessions.
   */
  private gate(
    risk: RiskAssessment,
    supervisedAction?: ApprovalAction,
    alwaysRisky = false,
  ): PolicyDecision {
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

  /**
   * What an approval for the session covers: a command in its working directory (the same
   * relative path elsewhere is another file), or the exact paths.
   */
  private key(call: PermissionCall): string {
    const { action, resources } = call.request;
    if (action === "shell") return `shell:${this.workdir(call)}\n${commandOf(call)}`;
    const named = `${action}:${[...resources].sort().join("\n")}`;
    return PATH_ACTIONS.includes(action) ? named : `${named}\n${stableJson(call.toolInput)}`;
  }

  /** Where a shell call runs: its `workdir`, else the worktree. */
  private workdir(call: PermissionCall): string {
    const workdir = str(call.toolInput, "workdir");
    return workdir ? resolveAgainst(workdir, this.ctx) : this.ctx.cwd;
  }
}

/** The command an OpenCode `shell` ask is about: the tool input, else its parsed parts. */
export function commandOf(call: PermissionCall): string {
  return str(call.toolInput, "command") ?? call.request.resources.join(" && ");
}

/** `C:/work/other/*` -> `C:/work/other`. */
function dirOf(resource: string): string {
  return resource.replace(/[\\/]\*$/, "");
}

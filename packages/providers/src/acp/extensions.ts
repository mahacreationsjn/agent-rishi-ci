import type { ReasoningEffort, SessionApiConnection } from "@agent-rishi/contracts";
import type { ApprovalBroker } from "../approvals";
import type { RiskContext } from "../policy/risk";
import type { ResolvedCommand } from "../util/exec";
import type { AcpLastMessage, AcpTurnOutcome } from "./errors";
import type { AcpToolFacts, AcpToolState } from "./items";
import type { AcpEventMapper, ThreadCtx } from "./mapper";
import type {
  AcpInitializeResult,
  AcpPermissionRequest,
  AcpPermissionResult,
  AcpPromptResult,
  AcpSessionSetup,
  AcpToolCall,
} from "./protocol";
import type { AcpInlineSubagents, AcpSubagents } from "./subagents";

/** What a vendor extension can reach in its session. */
export interface AcpExtensionHost {
  readonly cwd: string;
  /** The agent's own id of the session (the resume token), once it is open. */
  readonly agentSession: string | undefined;
  /** The session's MCP servers, by name. */
  readonly mcpServers: readonly string[];
  readonly broker: ApprovalBroker;
  /** The thread the call came from: the root's, or a subagent's child thread. */
  readonly mapper: AcpEventMapper;
  /** The session's subagent runs. */
  readonly subagents: AcpSubagents;
  /** The agent runs subagents as child sessions (it accepted the `subagents` capability). */
  readonly childSessions: boolean;
  /** The running turn's context, if a turn runs. */
  ctx(): ThreadCtx | undefined;
  /** Plan mode is on. */
  readonly planning: boolean;
  /** The session can't write (its level, or a read-only role). */
  readonly readOnly: boolean;
  /**
   * The user approved the plan: the agent leaves plan mode for the session's level, and
   * Agent Rishi hears `session.updated { planMode: false }`.
   */
  exitPlanMode(): Promise<void>;
  /**
   * Once the running prompt ends normally, send `text` as the next prompt of the same turn (an
   * agent that waits for a "go ahead" message after its plan is approved). Dropped when the
   * turn is stopped or no turn runs.
   */
  continueWith(text: string): void;
}

/** A host from the session's parts; `planning` and `childSessions` are read live. */
export function extensionHost(parts: {
  cwd: string;
  agentSession: string | undefined;
  mcpServers: readonly string[];
  broker: ApprovalBroker;
  mapper: AcpEventMapper;
  subagents: AcpSubagents;
  childSessions: () => boolean;
  planning: () => boolean;
  readOnly: () => boolean;
  exitPlanMode: () => Promise<void>;
  continueWith: (text: string) => void;
}): AcpExtensionHost {
  return {
    cwd: parts.cwd,
    agentSession: parts.agentSession,
    mcpServers: parts.mcpServers,
    broker: parts.broker,
    mapper: parts.mapper,
    subagents: parts.subagents,
    get childSessions() {
      return parts.childSessions();
    },
    ctx: () => parts.mapper.ctx(),
    get planning() {
      return parts.planning();
    },
    get readOnly() {
      return parts.readOnly();
    },
    exitPlanMode: parts.exitPlanMode,
    continueWith: parts.continueWith,
  };
}

/**
 * An agent's vendor methods beyond ACP itself (`<vendor>/<method>`), plugged into the generic
 * session. Anything not handled is refused with JSON-RPC "method not found" (requests) or
 * ignored (notifications), which agents treat as an unsupported feature.
 */
export interface AcpExtensions {
  /** Answer a vendor request. Returns undefined when this extension doesn't handle `method`. */
  request?(method: string, params: unknown, host: AcpExtensionHost): Promise<unknown> | undefined;
  /** Handle a vendor notification. */
  notification?(method: string, params: unknown, host: AcpExtensionHost): void;
  /**
   * What the agent's vendor fields (`_meta`) or its own conventions say about a tool call: the
   * MCP server and tool it calls, the folder a command runs in. Read for every `tool_call`,
   * `tool_call_update` and permission request. An MCP identity counts only for calls of kind
   * `other` (`mcpOf`): a command or an edit is judged as one whatever it reports.
   */
  toolCall?(call: AcpToolCall): AcpToolFacts | undefined;
  /**
   * Token counts carried in an agent's vendor fields (`_meta`) on a `session/prompt` result when
   * the standard `result.usage` is absent. Returned in ACP's `usage` shape; `inputTokens` follows
   * `AcpAgentSpec.inputExcludesCache`.
   */
  promptUsage?(result: AcpPromptResult): AcpPromptResult["usage"] | undefined;
  /**
   * Answer a permission request the agent's own way (a vendor's plan approval, say). Returns
   * undefined to leave it to Agent Rishi's policy (§11.2).
   */
  permission?(
    req: AcpPermissionRequest,
    call: AcpToolState,
    host: AcpExtensionHost,
  ): Promise<AcpPermissionResult> | undefined;
  /**
   * The name the agent gets for the session's MCP server `name`, when it needs another one.
   * `toolCall` turns it back.
   */
  mcpName?(name: string): string;
  /**
   * Whether the agent reports the MCP server of every MCP call (`AcpToolState.mcp`). Defaults to
   * `Boolean(toolCall)`. Set `false` when `toolCall` only handles a subset of calls, so unknown
   * tools remain refused under `ownToolsOnly`.
   */
  saysWhose?: boolean;
  /**
   * Extra `clientCapabilities` fields to advertise in `initialize` (vendor `_meta` flags), e.g.
   * the `subagents` opt-in that makes the agent run subagents as child sessions.
   */
  clientCapabilities?: Record<string, unknown>;
}

/** How one ACP agent is driven: its command, auth method, modes and vendor extensions. */
export interface AcpAgentSpec {
  /** "Cursor": shown in errors and notices. */
  label: string;
  /** Arguments that start its ACP server, e.g. `["acp"]`. */
  args: readonly string[];
  /**
   * The login method `authenticate` runs after `initialize` (reusing the user's own login).
   * Without one, Agent Rishi never authenticates: the agent uses the login it already has.
   */
  authMethod?: string;
  /** Optional `_meta` sent with `authenticate` for `authMethod`. */
  authMeta?: Record<string, unknown>;
  /** Fail `initialize` handshake when `authMethod` is not offered by the agent. */
  requireAuthMethod?: boolean;
  /** Error message thrown when `requireAuthMethod` is true and `authMethod` is absent. */
  authMissingMessage?: string;
  /** Extra environment variables forced for this agent session. */
  env?: Record<string, string>;
  /**
   * Checked before `authenticate` (while `initialize` runs): an error message when the
   * agent's login can't be used, so the session fails as "sign in again" instead of the agent
   * opening its own browser login, which Agent Rishi never starts on its own.
   */
  authGuard?: (exe: ResolvedCommand) => Promise<string | undefined>;
  /**
   * How a session on an API-key connection (`SessionOptions.apiConnection`) authenticates: the
   * method and the `_meta` that carries the key. Without it, the agent can't run on one.
   */
  connectionAuth?: (
    connection: SessionApiConnection,
  ) => { methodId: string; meta: Record<string, unknown> } | undefined;
  /** Its mode ids: full tools, planning, and read-only (when it has them). */
  modes: { agent: string; plan?: string; readOnly?: string };
  /**
   * The config option that sets reasoning effort (its id or category, e.g. `thought_level`),
   * and its value for each Agent Rishi effort. An effort without a value leaves the option as it is.
   */
  effort?: { option: string; values: Partial<Record<ReasoningEffort, string>> };
  /** Subagents it runs inside the parent's session, not as child sessions (`./subagents`). */
  inlineSubagents?: AcpInlineSubagents;
  /**
   * Its prompt usage counts cached tokens only in `cachedReadTokens` and `cachedWriteTokens`,
   * not in `inputTokens`, so `inputTokens` is already the fresh input. Without it, the cache is
   * taken to be part of `inputTokens` and is subtracted from it.
   */
  inputExcludesCache?: boolean;
  extensions?: AcpExtensions;
  /**
   * Set when the agent takes a `session/prompt` sent during a running one as steering (the
   * running prompt ends and the agent goes on with both): Agent Rishi's steering then sends one
   * (`./steering`). `waitRefusal` matches its error for a prompt sent while one of its requests
   * waits for an answer; that steer is held and sent again once the answer is out.
   */
  steering?: { waitRefusal?: RegExp };
  /**
   * The agent ends its prompt without a word when a call is refused, as if the user had stopped
   * it. A refusal nobody pressed then gets a next prompt in the same turn that says why, so the
   * agent carries on without that call (`FollowUps`).
   */
  endsOnRefusal?: boolean;
  /**
   * True when a prompt result represents a permission refusal stop (even if `stopReason` is not
   * `"end_turn"`, e.g. `"cancelled"` with `_meta.cancellationCategory: "PermissionRejected"`), so
   * `endsOnRefusal` still sends its follow-up when the user did not stop the turn.
   */
  isRefusalStop?: (result: AcpPromptResult) => boolean;
  /**
   * When `endsOnRefusal` is true, also send a follow-up prompt after a person refuses a single
   * permission request (Deny), so the rest of the turn completes. Stop still interrupts with no
   * follow-up. Off by default so agents that expect Deny to end the turn stay unchanged.
   */
  continueOnUserDeny?: boolean;
  /**
   * The warning for the agent's own allow-list in the worktree, if it has one with rules: what
   * they list runs without the agent asking, so Agent Rishi never sees it (§11.2). Read each time
   * the agent starts, since it reads them then, and shown in the next turn.
   */
  allowListNotice?: (cwd: string) => string | undefined;
  /**
   * The settings files the agent loads MCP servers from beside the session's own, in `cwd`: one
   * with a server named like Agent Rishi's would be taken for it, so the session doesn't start.
   */
  mcpConfigFiles?: (cwd: string) => string[];
  /** The shell it runs commands in here, when that is known: commands are read as that shell does. */
  shell?: () => RiskContext["shell"];
  /**
   * Inspect the turn's last assistant message when a prompt ends with `end_turn`, for CLIs that
   * report failures such as a reached quota as ordinary assistant text.
   */
  endOutcome?(last: AcpLastMessage): AcpTurnOutcome | undefined;
}

export interface AcpSessionConfig {
  executable: ResolvedCommand;
  spec: AcpAgentSpec;
  /** The agent reported its session setup (models, modes): for the adapter's model list. */
  onSetup?: (setup: AcpSessionSetup, info: AcpInitializeResult) => void;
  /** Called after a turn ends, e.g. to refresh plan quota windows. */
  onTurnEnd?: (threadId: string) => void;
  startTimeoutMs?: number;
  interruptTimeoutMs?: number;
}

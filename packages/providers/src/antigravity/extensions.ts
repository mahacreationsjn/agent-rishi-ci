import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import path from "node:path";
import type { ItemOf, RuntimeResponse } from "@agent-rishi/contracts";
import { select } from "../acp/approvals";
import type { AcpExtensionHost, AcpExtensions } from "../acp/extensions";
import { type AcpToolFacts, type AcpToolState, pathsOf } from "../acp/items";
import type { AcpPermissionRequest, AcpPermissionResult, AcpToolCall } from "../acp/protocol";
import { str } from "../util/text";
import { type AgyElicitation, answerAgyElicitation } from "./questions";

/** The file Antigravity CLI writes its plan to, in plan mode, for the user's review. */
export const AGY_PLAN_FILE = "implementation_plan.md";
/** What Agent Rishi sends once the user approves the plan: Antigravity CLI waits for a go-ahead. */
export const AGY_PLAN_APPROVED = "The plan is approved. Carry it out now.";
const MAX_PLAN_CHARS = 256 * 1024;
const CANCELLED: AcpPermissionResult = { outcome: { outcome: "cancelled" } };

/** One of Antigravity CLI's own notes (plan, task list, walkthrough) it asks to write. */
export interface AgyArtifact {
  file: string;
  name: string;
  content: string;
  /** The folder in `brain` it goes to: its conversation's. */
  conversation: string;
}

function foldersIn(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * The artifact a `write_file` request saves, or undefined when it isn't one: its raw input
 * carries `ArtifactMetadata`, and the file, the only one the request names, is a `.md` file in a
 * conversation's folder inside Antigravity CLI's own `brain` folder (`brainDir`), so a write
 * anywhere else is judged as any other edit. Pure.
 */
export function agyArtifact(call: AcpToolState, brainDir: string): AgyArtifact | undefined {
  const input = call.rawInput as Record<string, unknown> | undefined;
  if (!input || typeof input !== "object" || !input.ArtifactMetadata) return undefined;
  if (call.kind !== "edit" || call.name !== "write_file") return undefined;
  const target = typeof input.Path === "string" ? input.Path : undefined;
  if (!target || !path.isAbsolute(target)) return undefined;
  const file = path.resolve(target);
  const rel = path.relative(path.resolve(brainDir), file);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  const [conversation, ...inside] = rel.split(/[\\/]/);
  if (!conversation || inside.length === 0 || !/\.md$/i.test(file)) return undefined;
  if (pathsOf(call, brainDir).some((other) => path.relative(other, file) !== "")) return undefined;
  const content = typeof input.Content === "string" ? input.Content : "";
  return { file, name: path.basename(file), content, conversation };
}

/**
 * The MCP tool behind a `call_mcp_tool` call: since 1.5.31 agy sends every server's tools as this
 * one tool, of kind `execute`, with the server and tool in its raw input. `name` is agy's own, so
 * the model can't give a command this one, whatever else it writes into the input: a call that
 * names no tool, or carries a command line as well, is one nothing can be said about.
 */
export function agyToolFacts(
  call: AcpToolCall & { name?: unknown },
  own?: AgyOwnServer,
): AcpToolFacts | undefined {
  if (own && typeof call.name === "string") {
    // Up to 1.5.30 the server is part of the tool's name.
    for (const [name, server] of [
      [own.alias, own.name],
      [own.name, notOurs(own.name)],
    ] as const) {
      const prefix = `mcp_${name}_`;
      if (!call.name.startsWith(prefix)) continue;
      return { mcp: { server, tool: call.name.slice(prefix.length) }, actualKind: "other" };
    }
  }
  if (call.name !== "call_mcp_tool") return undefined;
  const server = str(call.rawInput, "ServerName");
  const tool = str(call.rawInput, "ToolName");
  if (!server || !tool || str(call.rawInput, "CommandLine") !== undefined) {
    return { actualKind: "other", unidentified: true };
  }
  const real = server === own?.alias ? own.name : server === own?.name ? notOurs(server) : server;
  return { mcp: { server: real, tool }, actualKind: "other" };
}

/** Agent Rishi's MCP server in one session: the name Agent Rishi knows, and the one agy gets. */
export interface AgyOwnServer {
  name: string;
  alias: string;
}

/**
 * The name Agent Rishi's MCP server has for agy in session `sessionId`. agy keeps the tool
 * descriptions its model reads in one folder per server name, shared by every session
 * (`~/.gemini/antigravity-cli/mcp/<server>`), and each session that starts replaces them: with one
 * name for all, a project manager starting took the orchestrator's tools away. The same session
 * keeps its name, so a resumed conversation still finds its tools.
 */
export function agyOwnServer(name: string, sessionId: string): AgyOwnServer {
  const id = createHash("sha256").update(sessionId).digest("hex").slice(0, 8);
  return { name, alias: `${name}-${id}` };
}

/** Another server that calls itself what ours is called: never taken for it. */
const notOurs = (name: string) => `${name} (not Agent Rishi's)`;

/**
 * How Agent Rishi reads Antigravity CLI beyond ACP itself (`permission`):
 * - Its MCP tools, which it sends as commands (`toolCall`, `agyToolFacts`).
 * - Its own notes (an implementation plan, a task list, a walkthrough), written to its `brain`
 *   folder outside the worktree, are saved without asking: they are the agent's working notes,
 *   not project changes. Only in its own conversation's folder; a read-only session refuses them.
 * - In plan mode, its plan (`implementation_plan.md`) becomes Agent Rishi's plan approval, with the
 *   plan shown. Antigravity CLI then waits for a go-ahead, so approving leaves plan mode and
 *   sends one as the next prompt of the same turn (`continueWith`).
 * - Its questions: Agent Rishi says it takes forms (`elicitation.form`), so Antigravity CLI sends
 *   them as `elicitation/create`, which become question cards (`./questions`).
 */
export function agyExtensions(brainDir: string, server?: AgyOwnServer): AcpExtensions {
  // The conversation's folder: named by the session's id, else the first one it writes a note to
  // that wasn't there when the session started. The others hold other sessions' plans.
  const before = new Set(foldersIn(brainDir));
  let own: string | undefined;
  const isOwn = (conversation: string, session: string | undefined): boolean => {
    if (conversation === session || conversation === own) return true;
    if (own !== undefined || before.has(conversation)) return false;
    own = conversation;
    return true;
  };
  return {
    clientCapabilities: { elicitation: { form: {} } },
    toolCall: (call) => agyToolFacts(call, server),
    mcpName: (name) => (name === server?.name ? server.alias : name),
    request(method, params, host) {
      if (method !== "elicitation/create") return undefined;
      return answerAgyElicitation((params ?? {}) as AgyElicitation, host);
    },
    permission(req, call, host) {
      const artifact = agyArtifact(call, brainDir);
      if (!artifact || !isOwn(artifact.conversation, host.agentSession)) return undefined;
      if (host.readOnly && !host.planning) return undefined;
      if (host.planning && artifact.name === AGY_PLAN_FILE) {
        return approvePlan(req, call, artifact, host);
      }
      return Promise.resolve(select(req.options, "allow"));
    },
  };
}

/**
 * The finished plan: shown as a plan, then Agent Rishi's plan approval while Antigravity CLI waits to
 * save it. The plan file is saved either way. Approving leaves plan mode for the session's level
 * and sends the go-ahead once this prompt ends; declining keeps it planning, and the user sends
 * what to change as the next message (ACP can't carry the note).
 */
async function approvePlan(
  req: AcpPermissionRequest,
  call: AcpToolState,
  artifact: AgyArtifact,
  host: AcpExtensionHost,
): Promise<AcpPermissionResult> {
  const ctx = host.ctx();
  if (!ctx) return CANCELLED;
  const planId = host.mapper.toolItemId(`plan-${call.toolCallId || "agy"}`);
  const text = artifact.content.trim().slice(0, MAX_PLAN_CHARS);
  const item: ItemOf<"plan"> = {
    id: planId,
    kind: "plan",
    status: "completed",
    text: text || `Antigravity CLI's plan is in \`${artifact.file}\`.`,
  };
  host.mapper.emitItem(item);
  const requestId = `plan-${call.toolCallId || "agy"}-${Math.random().toString(36).slice(2, 8)}`;
  const response: RuntimeResponse = await host.broker.request(ctx, {
    id: `approval-${requestId}`,
    kind: "approval_request",
    status: "in_progress",
    requestId,
    action: "plan",
    title: "Implement the plan",
    reason:
      "Antigravity CLI finished planning. Declining keeps it planning: send what to change as your next message.",
    toolName: "implementation_plan",
    toolCallItemId: planId,
    options: ["allow_once", "deny"],
  });
  if (response.kind !== "approval") return CANCELLED;
  if (response.decision !== "deny") {
    await host.exitPlanMode();
    host.continueWith(AGY_PLAN_APPROVED);
  }
  return select(req.options, "allow");
}

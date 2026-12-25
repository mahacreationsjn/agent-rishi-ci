import type { UserQuestion } from "@agent-rishi/contracts";
import type { RiskAssessment } from "../policy/risk";
import { shorten } from "../util/text";
import {
  type ApprovalContext,
  type ApprovalItem,
  approvedByPolicy,
  decisionOf,
} from "./approval-context";
import { handleElicitation } from "./elicitation";
import { commandRisk, patchRisk, permissionsRisk } from "./policy";
import type { ServerRequest } from "./protocol";
import type {
  CommandExecutionApprovalDecision,
  FileChangeApprovalDecision,
  FileSystemSpecialPath,
  NetworkApprovalContext,
  RequestPermissionProfile,
  ToolRequestUserInputResponse,
} from "./protocol/v2";
import { CodexRpcError } from "./rpc";

/** The item with the classifier's verdict, for the user to decide. */
function withRisk(item: ApprovalItem, risk: RiskAssessment): ApprovalItem {
  if (!risk.risky) return item;
  return {
    ...item,
    action: item.action === "network" ? item.action : risk.action,
    // The agent's own reason never hides the classifier's warning.
    reason: item.reason ? `${risk.reason} (agent: ${item.reason})` : risk.reason,
  };
}

/** What a command approval asks: the command, or the address the network is opened for. */
function commandTitle(command: string, network: NetworkApprovalContext | null | undefined): string {
  const run = command ? `Run \`${shorten(command, 100)}\`` : "Run a command";
  return network ? `Allow access to ${network.protocol}://${network.host}: ${run}` : run;
}

/** Every folder and pattern extra permissions open, and how, for the card. */
function describePermissions(permissions: RequestPermissionProfile): {
  title: string;
  paths: string[];
} {
  const fs = permissions.fileSystem;
  const write = [...(fs?.write ?? [])];
  const read = [...(fs?.read ?? [])];
  for (const { path, access } of fs?.entries ?? []) {
    const name =
      path.type === "path"
        ? path.path
        : path.type === "glob_pattern"
          ? path.pattern
          : specialName(path.value);
    if (access === "write") write.push(name);
    else if (access === "read") read.push(name);
  }
  const parts = [
    ...(permissions.network?.enabled ? ["use the network"] : []),
    ...(write.length ? [`write ${write.join(", ")}`] : []),
    ...(read.length ? [`read ${read.join(", ")}`] : []),
  ];
  return {
    title: parts.length ? `Let Codex ${parts.join("; ")}` : "Grant additional permissions",
    paths: [...new Set([...write, ...read])],
  };
}

/** Codex's names for folders it doesn't spell out. */
function specialName(value: FileSystemSpecialPath): string {
  const sub = "subpath" in value && value.subpath ? ` (${value.subpath})` : "";
  if (value.kind === "root") return "the whole disk";
  if (value.kind === "unknown") return `${value.path}${sub}`;
  return `${value.kind.replaceAll("_", " ")}${sub}`;
}

/**
 * A question whose answer is a secret. Answers are kept in the transcript as they are, so Agent
 * Rishi takes none here: Codex gets no answer, and the transcript says why.
 */
function refuseSecret(
  p: { itemId: string; threadId: string; turnId: string; questions: { question: string }[] },
  ac: ApprovalContext,
): ToolRequestUserInputResponse {
  ac.broker.record(ac.ctx(p.threadId, p.turnId), {
    id: `question-${p.itemId}`,
    kind: "approval_request",
    status: "declined",
    requestId: p.itemId,
    action: "other",
    title: `Codex asked for a secret: ${shorten(p.questions[0]?.question ?? "", 100)}`,
    reason:
      "Agent Rishi doesn't take secrets in the conversation, where they would be kept. Give it to the session through the Vault or your environment.",
    options: ["deny"],
    decision: "deny",
    decidedBy: "policy",
  });
  return { answers: {} };
}

/** Handle an app-server -> client request. Resolves with the JSON-RPC result. */
export async function handleServerRequest(
  req: ServerRequest,
  ac: ApprovalContext,
): Promise<unknown> {
  switch (req.method) {
    case "item/commandExecution/requestApproval": {
      const p = req.params;
      // The card shows what will run; Codex's parsed actions are only its reading of it.
      const command =
        p.command || (p.commandActions ?? []).map((a) => a.command).join(" && ") || "";
      const risk = commandRisk(
        [p.command ?? "", ...(p.commandActions ?? []).map((a) => a.command)],
        ac.risk,
        { cwd: p.cwd, stdin: p.kind === "writeStdin" },
      );
      const item: ApprovalItem = {
        id: `approval-${p.approvalId ?? p.itemId}`,
        kind: "approval_request",
        status: "in_progress",
        requestId: p.approvalId ?? p.itemId,
        action: p.networkApprovalContext ? "network" : "command",
        title: commandTitle(command, p.networkApprovalContext),
        ...(p.reason ? { reason: p.reason } : {}),
        ...(command ? { command } : {}),
        ...(p.cwd ? { cwd: p.cwd } : {}),
        toolName: "shell",
        toolCallItemId: p.itemId,
        options: ["allow_once", "allow_session", "deny"],
      };
      if (approvedByPolicy(ac, p, item, risk)) return { decision: "accept" };
      const response = await ac.broker.request(ac.ctx(p.threadId, p.turnId), withRisk(item, risk));
      const map: Record<string, CommandExecutionApprovalDecision> = {
        allow_once: "accept",
        allow_session: "acceptForSession",
        deny: "decline",
        cancel: "cancel",
      };
      return { decision: map[decisionOf(response)] ?? "cancel" };
    }
    case "item/fileChange/requestApproval": {
      const p = req.params;
      const paths = ac.filePaths(p.itemId) ?? [];
      const edits =
        paths.length === 1
          ? `Edit ${paths[0]}`
          : paths.length
            ? `Edit ${paths.length} files`
            : "Apply a patch";
      // Approving also lets Codex write there for the rest of the session.
      const shown = p.grantRoot ? [...paths, p.grantRoot] : paths;
      const item: ApprovalItem = {
        id: `approval-${p.itemId}`,
        kind: "approval_request",
        status: "in_progress",
        requestId: p.itemId,
        action: p.grantRoot ? "outside_worktree" : "file_change",
        title: p.grantRoot ? `${edits}, and write anywhere in ${p.grantRoot} from now on` : edits,
        ...(p.reason ? { reason: p.reason } : {}),
        ...(shown.length ? { paths: shown } : {}),
        toolName: "apply_patch",
        toolCallItemId: p.itemId,
        options: ["allow_once", "allow_session", "deny"],
      };
      const risk = patchRisk(paths, p.grantRoot, ac.risk);
      if (approvedByPolicy(ac, p, item, risk)) return { decision: "accept" };
      const response = await ac.broker.request(ac.ctx(p.threadId, p.turnId), withRisk(item, risk));
      const map: Record<string, FileChangeApprovalDecision> = {
        allow_once: "accept",
        allow_session: "acceptForSession",
        deny: "decline",
        cancel: "cancel",
      };
      return { decision: map[decisionOf(response)] ?? "cancel" };
    }
    case "item/permissions/requestApproval": {
      const p = req.params;
      const { title, paths } = describePermissions(p.permissions);
      const item: ApprovalItem = {
        id: `approval-${p.itemId}`,
        kind: "approval_request",
        status: "in_progress",
        requestId: p.itemId,
        action: p.permissions.network ? "network" : "outside_worktree",
        title,
        ...(paths.length ? { paths } : {}),
        ...(p.reason ? { reason: p.reason } : {}),
        cwd: p.cwd,
        toolInput: JSON.parse(JSON.stringify(p.permissions)),
        options: ["allow_once", "allow_session", "deny"],
      };
      const granted = {
        ...(p.permissions.network ? { network: p.permissions.network } : {}),
        ...(p.permissions.fileSystem ? { fileSystem: p.permissions.fileSystem } : {}),
      };
      // Granted for this turn only, so the next request is judged again.
      const risk = permissionsRisk(p.permissions, ac.risk);
      if (approvedByPolicy(ac, p, item, risk)) return { permissions: granted, scope: "turn" };
      const response = await ac.broker.request(ac.ctx(p.threadId, p.turnId), withRisk(item, risk));
      const decision = decisionOf(response);
      if (decision === "allow_once" || decision === "allow_session") {
        return { permissions: granted, scope: decision === "allow_session" ? "session" : "turn" };
      }
      return { permissions: {}, scope: "turn" };
    }
    case "item/tool/requestUserInput": {
      const p = req.params;
      if (p.questions.some((q) => q.isSecret)) return refuseSecret(p, ac);
      const questions: UserQuestion[] = p.questions.map((q) => ({
        id: q.id,
        header: q.header,
        question: q.question,
        options: (q.options ?? []).map((o) => ({ label: o.label, description: o.description })),
        multiSelect: false,
        allowFreeText: q.isOther || !q.options?.length,
      }));
      const response = await ac.broker.request(ac.ctx(p.threadId, p.turnId), {
        id: `question-${p.itemId}`,
        kind: "user_question",
        status: "in_progress",
        requestId: p.itemId,
        questions,
      });
      const answers: ToolRequestUserInputResponse["answers"] = {};
      if (response.kind === "answer") {
        for (const [id, values] of Object.entries(response.answers))
          answers[id] = { answers: values };
      }
      return { answers };
    }
    case "mcpServer/elicitation/request":
      return handleElicitation(req.params, ac);
    case "execCommandApproval":
    case "applyPatchApproval":
      // Legacy v1 approvals; v2 clients never receive them, but never leave the agent hanging.
      return { decision: { denied: { rejection: "Unsupported approval request" } } };
    default:
      throw new CodexRpcError(-32601, `Agent Rishi does not handle ${req.method}`);
  }
}

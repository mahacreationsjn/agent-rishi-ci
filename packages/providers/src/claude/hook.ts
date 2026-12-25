import path from "node:path";
import type { HookCallback, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import { str } from "../util/text";
import type { ClaudePolicy } from "./permissions";

/** The most calls whose folder is remembered; a call is answered long before that. */
const MOST_CALLS = 1000;

/**
 * The shell's current directory for each tool call, as Claude reports it to the hook: a `cd` in an
 * earlier Bash call persists, and each subagent has its own. Kept by call, since Claude asks about
 * one (`canUseTool`) after others' hooks may have run.
 */
export class ShellDirs {
  private readonly byCall = new Map<string, string>();

  note(toolUseId: string | undefined, dir: string | undefined): void {
    if (!toolUseId || !dir) return;
    this.byCall.set(toolUseId, dir);
    if (this.byCall.size > MOST_CALLS) {
      const [oldest] = this.byCall.keys();
      if (oldest !== undefined) this.byCall.delete(oldest);
    }
  }

  of(toolUseId: string): string | undefined {
    return this.byCall.get(toolUseId);
  }

  /** The hook reported folders, but none for this call: nothing says where it runs. */
  isMissing(toolUseId: string): boolean {
    return this.byCall.size > 0 && !this.byCall.has(toolUseId);
  }
}

const decision = (
  permissionDecision: "deny" | "ask",
  permissionDecisionReason: string,
): HookJSONOutput => ({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision, permissionDecisionReason },
});

/**
 * Agent Rishi's PreToolUse hook. It sees every tool call, including ones Claude would allow on
 * its own: refusals (read-only, plan mode) are denied outright, and gated calls are sent to
 * `canUseTool` with `ask`, in every permission mode. A call it fails to judge is denied: Claude
 * Code goes on without a hook that threw.
 */
export function policyHook(policy: ClaudePolicy, shell: ShellDirs): HookCallback {
  return async (hookInput, toolUseId) => {
    try {
      const name = str(hookInput, "tool_name") ?? "";
      const toolInput = ((hookInput as { tool_input?: unknown }).tool_input ?? {}) as Record<
        string,
        unknown
      >;
      const cwd = str(hookInput, "cwd");
      const dir = cwd && (path.isAbsolute(cwd) || path.win32.isAbsolute(cwd)) ? cwd : undefined;
      shell.note(str(hookInput, "tool_use_id") ?? toolUseId, dir);
      const denied = policy.denial(name, toolInput, dir);
      if (denied) return decision("deny", denied);
      const gate = policy.gate(name, toolInput, dir);
      return gate.ask ? decision("ask", gate.reason) : {};
    } catch {
      return decision("deny", "Agent Rishi couldn't judge this call, so it was refused.");
    }
  };
}

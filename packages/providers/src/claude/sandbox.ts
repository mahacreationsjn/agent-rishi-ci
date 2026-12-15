import path from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { type ResolvedCommand, spawnResolved } from "../util/exec";

/**
 * How the SDK starts a Claude Code that runs in an OS sandbox (§11.2); nothing for one without.
 * The sandbox also shows it the session's private MCP file. The SDK reads no error output of a
 * process it didn't start, so that is passed on here.
 */
export function sandboxedSpawn(
  cmd: ResolvedCommand,
  mcpConfigFile: string | undefined,
  stderr: ((data: string) => void) | undefined,
): Pick<Options, "spawnClaudeCodeProcess"> {
  const { sandbox } = cmd;
  if (!sandbox) return {};
  const readable = [
    ...(sandbox.readable ?? []),
    ...(mcpConfigFile ? [path.dirname(mcpConfigFile)] : []),
  ];
  return {
    spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
      const child = spawnResolved(
        { kind: "native", path: command, sandbox: { ...sandbox, readable } },
        args,
        { cwd, env, signal, stdio: ["pipe", "pipe", "pipe"] },
      );
      child.stderr?.setEncoding("utf8").on("data", (data: string) => stderr?.(data));
      if (!child.stdin || !child.stdout) throw new Error("Claude Code started without its pipes");
      return Object.assign(child, { stdin: child.stdin, stdout: child.stdout });
    },
  };
}

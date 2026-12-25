import { homedir } from "node:os";
import path from "node:path";
import { field, readSettingsFile, readSmallFile } from "../acp/allow-lists";
import { shorten, str } from "../util/text";
import type { TurnOutcome } from "./errors";
import type { OpenCodePolicy } from "./policy";
import { PROJECT_CONFIG_FILES } from "./project-config";

/** A command's text runs these while OpenCode fills it in: `!\`git log\``. */
const SHELL_PART = /!`([^`]+)`/g;

/** The text of the command `name`, from the files OpenCode reads it from; the project's first. */
function templateOf(name: string, cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const config = path.join(env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "opencode");
  // A name with folders (`team/review`) is a path below the commands folder, never above it.
  if (name.split(/[\\/]/).includes("..")) return undefined;
  for (const root of [path.join(cwd, ".opencode"), config]) {
    for (const folder of ["command", "commands"]) {
      const text = readSmallFile(path.join(root, folder, `${name}.md`));
      if (typeof text === "string") return text;
    }
  }
  const files = [
    ...PROJECT_CONFIG_FILES.map((rel) => path.join(cwd, rel)),
    path.join(config, "opencode.jsonc"),
    path.join(config, "opencode.json"),
  ];
  for (const file of files) {
    const settings = readSettingsFile(file);
    if (!settings.exists) continue;
    const text = str(field(field(settings.data, "command"), name), "template");
    if (text !== undefined) return text;
  }
  return undefined;
}

/**
 * The shell commands that filling in `/<name> <args>` runs. OpenCode runs them itself, without a
 * permission request, so Agent Rishi judges them before it sends the command.
 */
export function commandShellParts(
  name: string,
  args: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const words = args.split(/\s+/).filter(Boolean);
  const text = (templateOf(name, cwd, env) ?? "")
    .replaceAll("$ARGUMENTS", () => args)
    .replace(/\$(\d+)/g, (_, n: string) => words[Number(n) - 1] ?? "");
  return [...text.matchAll(SHELL_PART)].map((m) => m[1] as string);
}

/** The turn's failure for a command whose shell parts the session's level asks about. */
export function refusedCommand(
  { name, args }: { name: string; args: string },
  { cwd, env }: { cwd: string; env?: Record<string, string> | undefined },
  policy: OpenCodePolicy,
): TurnOutcome | undefined {
  for (const command of commandShellParts(name, args, cwd, { ...process.env, ...env })) {
    const decision = policy.decide({
      request: { id: "", sessionID: "", action: "shell", resources: [command] },
    });
    if (decision.kind === "allow") continue;
    const why = decision.kind === "ask" ? decision.reason : decision.message;
    return {
      type: "failed",
      code: "opencode_command_refused",
      kind: "fatal",
      message: `/${name} runs \`${shorten(command, 100)}\` as OpenCode fills it in, without asking, and this session's permission level doesn't allow that by itself (${why}). Run that command yourself, or ask the agent to, and send the rest as a message.`,
    };
  }
  return undefined;
}

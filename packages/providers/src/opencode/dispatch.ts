import type { SessionOptions, UserInput } from "@agent-rishi/contracts";
import { withInstructions } from "../acp/prompt";
import type { OpenCodeClient } from "./client";
import { refusedCommand } from "./command-shell";
import { type OpenCodeCommands, type OpenCodeRoute, runCommand, withSkill } from "./commands";
import { toPromptBody } from "./config";
import type { TurnOutcome } from "./errors";
import type { OpenCodePolicy } from "./policy";

/**
 * How the input goes to OpenCode (§13). Only the user runs a command, and not in a read-only
 * session: OpenCode fills in a command's text itself, shell parts and all, without asking.
 */
export async function routeInput(
  input: UserInput,
  commands: OpenCodeCommands,
  client: OpenCodeClient,
  policy: OpenCodePolicy,
): Promise<OpenCodeRoute> {
  const route = await commands.resolve(input.text, client);
  if (route.type !== "command") return route;
  return input.from || policy.isReadOnly ? { type: "prompt" } : route;
}

/**
 * Send the input by its route (§13): `/<name>` runs a command OpenCode listed, or attaches a
 * skill it listed; anything else is a prompt. A command that is refused comes back as the turn's
 * failure. Instructions not yet given wait for the next prompt (a command's text is its
 * arguments).
 */
export async function dispatchInput(
  input: UserInput,
  route: OpenCodeRoute,
  to: {
    client: OpenCodeClient;
    /** The session's address. */
    path: string;
    opts: SessionOptions;
    policy: OpenCodePolicy;
    instructions: () => string | undefined;
  },
): Promise<TurnOutcome | undefined> {
  if (route.type === "command") {
    const refused = refusedCommand(route, to.opts, to.policy);
    return refused ?? runCommand(to.client, to.path, route, input);
  }
  const body = toPromptBody(withInstructions(input, to.instructions()));
  const moved = body.text.length - input.text.length;
  await to.client.post(`${to.path}/prompt`, withSkill(body, route, moved));
  return undefined;
}

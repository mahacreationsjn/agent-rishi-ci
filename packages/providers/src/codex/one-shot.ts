import type { OneShotUsage } from "@agent-rishi/contracts";
import type { ResolvedCommand } from "../util/exec";
import { explicitModel } from "../util/model";
import { scratchFolder } from "../util/scratch-folder";
import {
  type OneShotAnswer,
  OneShotError,
  type OneShotRequest,
  oneShotSignal,
  oneShotUsage,
  type UtilityModel,
} from "../utility";
import { classifyCodexError } from "./errors";
import { readCodexModels } from "./models";
import { startAppServer } from "./process";
import type { ServerNotification } from "./protocol";
import type { ThreadStartResponse } from "./protocol/v2";
import { configuredServers, denyServerRequest, toolsOff } from "./restricted";
import { tokenUsage } from "./usage";

/** Empty string = the user's configured Codex model. */
export const CODEX_UTILITY_MODEL = "";

/**
 * One-shot Codex call for the utility model: an ephemeral thread in a read-only sandbox with
 * approvals off, low reasoning effort, and no tools (`toolsOff`): the text it reads may come from
 * anyone. Returns the final agent message. When no model was chosen and the account doesn't have
 * the configured one, the job runs once more on a model Codex lists for that account.
 */
export class CodexUtilityModel implements UtilityModel {
  readonly providerId = "codex";
  readonly defaultModel = CODEX_UTILITY_MODEL;

  constructor(private readonly resolveExecutable: () => ResolvedCommand | undefined) {}

  async runOneShot(request: OneShotRequest): Promise<OneShotAnswer> {
    const exe = this.resolveExecutable();
    if (!exe) throw new Error("Codex is not installed");
    const { signal, dispose } = oneShotSignal(request);
    let finish: (text: string) => void = () => {};
    let fail: (error: Error) => void = () => {};
    /** The answer of the turn started next. */
    const nextAnswer = () => {
      const answer = new Promise<string>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
      // Awaited only once the turn started; a failure before that is thrown on its own.
      answer.catch(() => undefined);
      return answer;
    };
    let done = nextAnswer();
    const aborted = () => (signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    if (signal.aborted) {
      dispose();
      throw aborted();
    }
    let threadId: string | undefined;
    let last = "";
    /** The thread's token total so far: an ephemeral thread runs this one turn. */
    let used: OneShotUsage | undefined;
    /** The model the last thread ran on, as Codex names it. */
    let ranOn: string | undefined;
    const onNotification = (n: ServerNotification) => {
      if (
        n.method === "item/completed" &&
        n.params.item.type === "agentMessage" &&
        n.params.threadId === threadId
      ) {
        last = n.params.item.text;
      } else if (n.method === "thread/tokenUsage/updated" && n.params.threadId === threadId) {
        used = oneShotUsage(tokenUsage(n.params.tokenUsage));
      } else if (n.method === "turn/completed" && n.params.threadId === threadId) {
        if (n.params.turn.status === "completed") finish(last.trim());
        else
          fail(
            new OneShotError(
              n.params.turn.error?.message ?? `Utility turn ${n.params.turn.status}`,
              used,
              ranOn,
            ),
          );
      }
    };
    let started: Awaited<ReturnType<typeof startAppServer>>;
    try {
      started = await startAppServer(
        exe,
        {
          onNotification,
          onRequest: denyServerRequest,
          onExit: (code) => fail(new Error(`codex app-server exited (code ${code ?? "unknown"})`)),
        },
        // A stalled handshake ends with the job: app-server is closed on abort.
        { cwd: scratchFolder(), signal },
      );
    } catch (error) {
      dispose();
      throw signal.aborted ? aborted() : error;
    }
    const { rpc } = started;
    // Aborted (a timeout, or the owner's tool kinds declared, §7): app-server is closed at once,
    // so no turn starts after it, and nothing more is sent.
    const onAbort = () => {
      fail(aborted());
      void rpc.close();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    const live = () => {
      if (signal.aborted) throw aborted();
    };
    try {
      live();
      const model = explicitModel(request.model ?? CODEX_UTILITY_MODEL);
      // Fails the call when Codex can't say what to turn off.
      const servers = await configuredServers(
        (m, p) => rpc.request(m, p as never),
        scratchFolder(),
      );
      const config = { ...toolsOff(servers), "features.image_generation": false };
      const run = async (on: string | undefined): Promise<OneShotAnswer> => {
        live();
        used = undefined;
        const thread = await rpc.request<ThreadStartResponse>("thread/start", {
          cwd: scratchFolder(),
          ephemeral: true,
          approvalPolicy: "never",
          sandbox: "read-only",
          ...(on ? { model: on } : {}),
          config,
          ...(request.system ? { baseInstructions: request.system } : {}),
        });
        threadId = thread.thread.id;
        ranOn = thread.model;
        live();
        await rpc.request("turn/start", {
          threadId,
          input: [{ type: "text", text: request.prompt, text_elements: [] }],
          effort: "low",
        });
        const text = await done;
        return { text, ...(ranOn ? { model: ranOn } : {}), ...(used ? { usage: used } : {}) };
      };
      try {
        return await run(model);
      } catch (error) {
        const refused =
          error instanceof Error && classifyCodexError(null, error.message) === "model_refused";
        if (model || !refused) throw error;
        // The model in the user's Codex config isn't in their plan: nothing ran yet.
        const offered = await readCodexModels(rpc).catch(() => []);
        const others = offered.filter((m) => m.id !== ranOn);
        const other = others.find((m) => m.isDefault) ?? others[0];
        if (!other) throw error;
        last = "";
        done = nextAnswer();
        return await run(other.id);
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      dispose();
      rpc.close();
    }
  }
}

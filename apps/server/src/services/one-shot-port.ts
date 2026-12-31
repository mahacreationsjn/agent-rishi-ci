import type { OneShotUsage } from "@agent-rishi/contracts";
import type { RunnerPort } from "./runner-port";

/** A one-shot's answer: the model that answered and, where the CLI reported it, what it used. */
export interface OneShotResult {
  text: string;
  model: string;
  usage?: OneShotUsage;
}

/** A one-shot that failed after its CLI reported what it used. */
export class OneShotFailed extends Error {
  constructor(
    message: string,
    readonly result: OneShotResult,
  ) {
    super(message);
    this.name = "OneShotFailed";
  }
}

/** Utility-model calls through the runner (`provider.oneShot`), so the server spawns nothing. */
export interface OneShotPort {
  oneShot(
    providerId: string,
    req: { prompt: string; system?: string; model?: string; timeoutMs?: number },
  ): Promise<OneShotResult>;
  /** Providers that can run one-shots, in preference order. */
  available(): string[];
}

/** What a small job used, for the usage ledger (§7.4). */
export interface UtilityUsage {
  job: string;
  provider: string;
  model: string;
  usage: OneShotUsage;
  projectId: string | null;
  failed?: boolean;
}

/** Runs work under the owner's tool kinds (`ToolKindsSync.run`, §7). */
export type WithToolKinds = <T>(
  runner: RunnerPort,
  send: (digest: string | undefined) => Promise<T>,
) => Promise<T>;

export function runnerOneShot(runner: RunnerPort, withToolKinds?: WithToolKinds): OneShotPort {
  return {
    oneShot: async (providerId, req) => {
      const send = (toolKindsDigest: string | undefined) =>
        runner.request(
          {
            name: "provider.oneShot",
            providerId,
            ...req,
            ...(toolKindsDigest ? { toolKindsDigest } : {}),
          },
          (req.timeoutMs ?? 60_000) + 5_000,
        );
      const answer = withToolKinds ? await withToolKinds(runner, send) : await send(undefined);
      // An older runner sends no usage: the job then records nothing.
      const result: OneShotResult = {
        text: answer.text,
        model: answer.model,
        ...(answer.usage ? { usage: answer.usage } : {}),
      };
      if (answer.failed !== undefined) throw new OneShotFailed(answer.failed, result);
      return result;
    },
    available: () => runner.providers().map((p) => p.id),
  };
}

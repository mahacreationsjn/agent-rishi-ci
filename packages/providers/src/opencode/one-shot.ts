import type { ResolvedCommand } from "../util/exec";
import { explicitModel } from "../util/model";
import { scratchFolder } from "../util/scratch-folder";
import {
  type OneShotAnswer,
  type OneShotRequest,
  oneShotSignal,
  type UtilityModel,
} from "../utility";
import type { OpenCodeClient } from "./client";
import { modelRef } from "./config";
import { cheapUtilityModel } from "./models";
import type { OcModelRef } from "./protocol";
import { type CatalogPolling, readProviderCatalog, waitForModel } from "./ready";
import { OpenCodeServer } from "./server";

/** Empty string = no model chosen in Settings: a cheap one is picked (`cheapUtilityModel`). */
export const OPENCODE_UTILITY_MODEL = "";

/**
 * One-shot OpenCode call for the utility model (§7.4): a short-lived private server answers
 * `POST /api/experimental/generate/text`, a plain text generation with no session, no tools and
 * no MCP servers. That endpoint takes no system prompt, so `system` goes in front of the prompt.
 * With no model chosen in Settings, the cheapest model from the default model's provider is
 * used, read from the same server's model lists (no model call).
 */
export class OpenCodeUtilityModel implements UtilityModel {
  readonly providerId = "opencode";
  readonly defaultModel = OPENCODE_UTILITY_MODEL;

  constructor(
    private readonly resolveExecutable: () => ResolvedCommand | undefined,
    /** How the model lists are polled for the cheap model (tests shorten it). */
    private readonly catalog: CatalogPolling = {},
  ) {}

  async runOneShot(request: OneShotRequest): Promise<OneShotAnswer> {
    const exe = this.resolveExecutable();
    if (!exe) throw new Error("OpenCode is not installed");
    const { signal, dispose } = oneShotSignal(request);
    let server: OpenCodeServer | undefined;
    try {
      server = await OpenCodeServer.start(exe, { cwd: scratchFolder(), signal });
      const model = explicitModel(request.model)
        ? modelRef(request.model)
        : await cheapModel(server.client, signal, this.catalog);
      const prompt = request.system
        ? `${request.system.trim()}\n\n---\n\n${request.prompt}`
        : request.prompt;
      const { client } = server;
      const generate = () =>
        client.post<{ data?: { text?: string } }>(
          "/api/experimental/generate/text",
          { prompt, ...(model ? { model } : {}) },
          signal,
        );
      const res = await generate().catch(async (error: unknown) => {
        // A model chosen in Settings may not be loaded yet; nothing was generated or billed.
        const loading = model && error instanceof Error && /model not found/i.test(error.message);
        if (!loading) throw error;
        if (!(await waitForModel(client, model, signal, this.catalog))) throw error;
        return generate();
      });
      // Its answer carries no token counts, so none are reported (unknown, not 0).
      const text = (res?.data?.text ?? "").trim();
      return model ? { text, model: `${model.providerID}/${model.id}` } : { text };
    } catch (error) {
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
      }
      throw freeModelRefusal(error) ?? error;
    } finally {
      dispose();
      await server?.close();
    }
  }
}

/**
 * OpenCode's gateway answers its free models only in OpenCode's own sessions; a plain generation
 * is refused as "Free usage limit reached", whatever was used. Said as what it is.
 */
export function freeModelRefusal(error: unknown): Error | undefined {
  if (!(error instanceof Error) || !/free models work in opencode/i.test(error.message)) return;
  return new Error(
    "OpenCode runs its free models only in agent sessions, not for small jobs like this one. Sign in to another agent CLI, or choose a paid model in Settings › Utility model",
  );
}

/** The cheap utility model, or undefined (OpenCode's default) when the lists can't be read. */
async function cheapModel(
  client: OpenCodeClient,
  signal: AbortSignal,
  polling: CatalogPolling,
): Promise<OcModelRef | undefined> {
  try {
    // The lists load asynchronously after the server prints its URL (#651): read them the
    // same settling way the picker probe does, so utility jobs keep their cheap model.
    const catalog = await readProviderCatalog(client, signal, polling);
    return cheapUtilityModel(catalog.models, catalog.defaultModel);
  } catch (error) {
    if (signal.aborted) throw error;
    return undefined;
  }
}

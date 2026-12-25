import { createImageEngineRegistry, type ImageEngineRegistry } from "@agent-rishi/providers";
import type { ServicesOptions } from "./container";
import type { SecretStore } from "./secrets";
import { DesktopUpdateService } from "./updates/desktop";
import { notesSources, selfUpdateOn, updateRegistry } from "./updates/registry";
import { UpdateService, type Updates } from "./updates/service";

/** The built-in image engines, reading Gemini and OpenAI keys from the OS keychain. */
export function defaultImageEngines(secrets: SecretStore): ImageEngineRegistry {
  const key = (name: "gemini.apiKey" | "openai.apiKey") => async () =>
    (await secrets.get(name)) ?? undefined;
  return createImageEngineRegistry({
    gemini: { apiKey: key("gemini.apiKey") },
    openai: { apiKey: key("openai.apiKey") },
  });
}

/** Self-update (npm, or the desktop app's updater): off by default, see `checksDisabled`. */
export function createUpdates(
  opts: Pick<ServicesOptions, "settings" | "updates" | "selfUpdate" | "paths" | "log">,
): Updates {
  const common = {
    mode: () => opts.settings.get().updates.mode,
    // Off unless asked for (the update tests): Agent Rishi updates from its git repository, and
    // no npm package or release feed is its own.
    checksDisabled: process.env.AGENT_RISHI_UPDATE_CHECK !== "1",
    notes: notesSources(),
    fetch: opts.updates?.fetch,
    intervalMs: opts.updates?.intervalMs,
    log: opts.log,
  };
  const desktop = opts.selfUpdate?.desktop;
  if (desktop) return new DesktopUpdateService({ ...common, desktop });
  return new UpdateService({
    ...common,
    checksDisabled: !selfUpdateOn(),
    home: opts.paths.home,
    host: opts.selfUpdate,
    registry: updateRegistry(),
  });
}

import { createImageEngineRegistry, type ImageEngineRegistry } from "@agent-rishi/providers";
import { CliUpdateService } from "./cli-updates";
import type { ServicesOptions } from "./container";
import type { RunnerRouter } from "./runner-port";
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

/**
 * Self-update. The installed desktop app follows `settings.updates.mode` with its own release
 * feed. The npm one stays off unless asked for (`selfUpdateOn`): no npm package is ours.
 */
export function createUpdates(
  opts: Pick<ServicesOptions, "settings" | "updates" | "selfUpdate" | "paths" | "log">,
): Updates {
  const common = {
    mode: () => opts.settings.get().updates.mode,
    notes: notesSources(process.env, opts.selfUpdate?.releaseRepository),
    fetch: opts.updates?.fetch,
    intervalMs: opts.updates?.intervalMs,
    log: opts.log,
  };
  const desktop = opts.selfUpdate?.desktop;
  if (desktop) {
    return new DesktopUpdateService({
      ...common,
      checksDisabled: process.env.AGENT_RISHI_UPDATE_CHECK === "0",
      desktop,
      repository: opts.selfUpdate?.releaseRepository,
    });
  }
  return new UpdateService({
    ...common,
    checksDisabled: !selfUpdateOn(),
    home: opts.paths.home,
    host: opts.selfUpdate,
    registry: updateRegistry(),
  });
}

/** Agent CLI version checks and updates (daily, on Refresh models, and manual). */
export function createCliUpdates(
  opts: Pick<ServicesOptions, "settings" | "paths" | "runner" | "log">,
  runners: RunnerRouter,
): CliUpdateService {
  return new CliUpdateService({
    home: opts.paths.home,
    mode: () => opts.settings.get().providers.cliUpdates,
    runner: opts.runner,
    runners,
    log: opts.log,
  });
}

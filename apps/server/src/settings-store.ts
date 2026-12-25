import { existsSync } from "node:fs";
import { Settings, type SettingsPatch } from "@agent-rishi/contracts";
import { readJsonFile, writeJsonFile } from "./json-file";
import { type FileReset, loadUserJsonFile } from "./user-json-file";

/** Loads and saves `<home>/settings.json` (non-secret user settings). */
export class SettingsStore {
  private current: Settings;
  /**
   * Set when the file on disk could not be used (not valid JSON, or invalid settings): it was
   * kept as `settings.json.invalid-<timestamp>` and Agent Rishi started from defaults.
   */
  readonly reset: FileReset | null;

  constructor(private readonly file: string) {
    const existed = existsSync(file);
    const { value, reset } = loadUserJsonFile(file, Settings);
    if (!existed) writeJsonFile(file, value);
    this.current = value;
    this.reset = reset;
  }

  /** The settings in `file`, or defaults when it is missing or broken. Never writes anything. */
  static read(file: string): Settings {
    const parsed = Settings.safeParse(readJsonFile(file) ?? {});
    return parsed.success ? parsed.data : Settings.parse({});
  }

  get(): Settings {
    return this.current;
  }

  /** Deep-merge a patch, validate, persist and return the new settings. Throws on invalid input. */
  update(patch: SettingsPatch): Settings {
    const next = Settings.parse(withoutUnset(deepMerge(this.current, patch)));
    writeJsonFile(this.file, next);
    this.current = next;
    return next;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A project's image override without the fields a patch set to `null`: those follow the global
 * settings again, in the same write that keeps the others.
 */
function withoutUnset(settings: Settings): unknown {
  const { projects } = settings.imageGeneration;
  const kept = Object.entries(projects).flatMap(([id, override]) => {
    const fields = Object.entries(override).filter(([, value]) => value !== null);
    return fields.length > 0 ? [[id, Object.fromEntries(fields)]] : [];
  });
  return {
    ...settings,
    imageGeneration: { ...settings.imageGeneration, projects: Object.fromEntries(kept) },
  };
}

/**
 * Recursively merge `patch` into `base`. Arrays and primitives replace; `undefined` is skipped;
 * `null` over an object or a missing key removes the key (so record entries such as per-project overrides can
 * be deleted, and schema defaults refill anything required).
 */
export function deepMerge<T>(base: T, patch: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(patch))
    return (patch === undefined ? base : patch) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null && (isPlainObject(out[key]) || out[key] === undefined)) {
      delete out[key];
      continue;
    }
    out[key] = deepMerge(out[key], value);
  }
  return out as T;
}

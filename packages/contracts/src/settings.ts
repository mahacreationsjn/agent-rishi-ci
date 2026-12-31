import { z } from "zod";
import { CliUpdateMode } from "./cli-updates";
import { AutonomyLevel, ProviderId, QuietHours, ReasoningEffort } from "./common";
import { SessionsSettings } from "./session-settings";
import { TokenSaverSettings } from "./token-saver";
import { UpdateMode } from "./updates";
import { VideoSettings } from "./video";
import { DictationEngine, WhisperModelId } from "./voice-api";

/** `auto` lets Agent Rishi pick the first ready provider (Claude, then Codex, then OpenCode). */
export const ProviderChoice = z.union([z.literal("auto"), ProviderId]);
export type ProviderChoice = z.infer<typeof ProviderChoice>;

/** Image engine choice (§12.5): `auto` picks Codex when logged in, `none` hides the tool. */
export const ImageEngineSetting = z.enum(["auto", "codex", "gemini", "openai", "none"]);
export type ImageEngineSetting = z.infer<typeof ImageEngineSetting>;

/**
 * What read-aloud speaks when a turn finishes (§11.3):
 * - `summary`: a spoken TL;DR of at most two short sentences from the utility model (§7.4),
 *   or the message's first sentence or two when the model can't produce one.
 * - `full`: the whole final message with code and markdown removed, no model call, capped at
 *   `READ_ALOUD_FULL_MAX_CHARS`.
 */
export const ReadAloudContent = z.enum(["summary", "full"]);
export type ReadAloudContent = z.infer<typeof ReadAloudContent>;

/** Hard cap on a spoken TL;DR, the model's output included (about 15 seconds of speech). */
export const READ_ALOUD_SUMMARY_MAX_CHARS = 220;
/** Safety cap on `full` read-aloud (roughly five minutes of speech). */
export const READ_ALOUD_FULL_MAX_CHARS = 5_000;

/**
 * Cut already-plain text to whole sentences within `maxChars`: as many leading sentences as fit,
 * or the first one cut at a word boundary with an ellipsis when even that is too long.
 */
export function speechExcerpt(plain: string, maxChars: number, maxSentences = Infinity): string {
  const text = plain.replace(/\s+/g, " ").trim();
  const sentences = text.split(/(?<=[.!?])\s+/);
  let out = "";
  for (const [i, sentence] of sentences.entries()) {
    if (i >= maxSentences) break;
    const next = out ? `${out} ${sentence}` : sentence;
    if (next.length > maxChars) break;
    out = next;
  }
  if (out) return out;
  const cut = text.slice(0, Math.max(0, maxChars - 3));
  const space = cut.lastIndexOf(" ");
  return `${(space > maxChars / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:-]+$/, "")}...`;
}

/** Per-project image generation override; unset fields fall back to the global settings. */
export const ImageGenerationOverride = z.object({
  engine: ImageEngineSetting.optional(),
  defaultSize: z.string().optional(),
  quality: z.enum(["auto", "low", "medium", "high"]).optional(),
  /** Images per day for this project (counted on its own, inside the global cap). */
  dailyCap: z.int().nonnegative().optional(),
});
export type ImageGenerationOverride = z.infer<typeof ImageGenerationOverride>;

/** Default provider/model/effort for one role. */
export const RoleDefaults = z.object({
  provider: ProviderChoice.default("auto"),
  model: z.string().nullable().default(null),
  effort: ReasoningEffort.nullable().default(null),
  /** Follow the provider's newest reported default (or alias target) for new sessions. */
  followNewest: z.boolean().default(false),
});
export type RoleDefaults = z.infer<typeof RoleDefaults>;

/** A model named by its provider and the provider's model id. */
export const ModelRef = z.object({
  provider: ProviderId,
  model: z.string().min(1),
});
export type ModelRef = z.infer<typeof ModelRef>;

/**
 * A model id the user added for a provider that doesn't list it (a new model, or one only
 * exposed through the provider's own config). The id is sent to the provider unchanged.
 */
export const CustomModel = z.object({
  id: z.string().trim().min(1).max(200),
  /** Shown instead of the id in the picker. */
  label: z.string().trim().min(1).max(100).optional(),
});
export type CustomModel = z.infer<typeof CustomModel>;

/** A provider's custom models: ids are unique. */
const CustomModelList = z
  .array(CustomModel)
  .refine((list) => new Set(list.map((m) => m.id)).size === list.length, {
    message: "Custom model ids must be unique",
  });

/**
 * What `models.profile` reads as when the stored value isn't a string: a name no profile file
 * can have, so the profile fails closed (`docs/foundation.md` §5).
 */
export const INVALID_PROFILE = "(not a profile name)";

/**
 * User settings persisted in `<home>/settings.json` (non-secret; API keys live in the OS
 * keychain). Every field has a default, so `Settings.parse({})` yields a complete object and
 * older files keep working as fields are added.
 */
export const Settings = z.object({
  schemaVersion: z.literal(1).default(1),
  appearance: z
    .object({
      theme: z.enum(["system", "dark", "light"]).default("dark"),
    })
    .prefault({}),
  /** Default autonomy level (§11.2), overridable per project and session. */
  autonomy: z
    .object({
      default: AutonomyLevel.default("auto"),
    })
    .prefault({}),
  providers: z
    .object({
      orchestrator: RoleDefaults.prefault({}),
      pm: RoleDefaults.prefault({}),
      agent: RoleDefaults.prefault({}),
      /**
       * "Switch provider automatically when a limit is hit" (§8.1): when the orchestrator's or a
       * PM's turn fails because its provider reached its usage limit, the role moves to another
       * ready provider by itself, and back once the limit has reset. Off: the turn fails as any
       * other. Agent sessions aren't moved; they wait for the reset (`sessions.autoRetry`).
       */
      autoSwitchOnLimit: z.boolean().default(true),
      /** Agent CLI update behavior: `auto`, `notify` (default), or `off`. */
      cliUpdates: CliUpdateMode.default("notify"),
    })
    .prefault({}),
  /**
   * Routing (`docs/foundation.md` §6): each role's ordered choices (`RouteChoice`), tried in
   * order when a new session is left to settings, and the utility model's. Empty: as before
   * routing, the role's provider setting, then Auto. Never refused when the file loads (each
   * entry is checked where it is used, and one that doesn't parse is left out), so a bad entry
   * can't reset the settings; a settings change is checked strictly before it is saved.
   */
  routing: z
    .object({
      orchestrator: z.array(z.unknown()).default([]).catch([]),
      pm: z.array(z.unknown()).default([]).catch([]),
      agent: z.array(z.unknown()).default([]).catch([]),
      utility: z.array(z.unknown()).default([]).catch([]),
    })
    .prefault({})
    .catch({ orchestrator: [], pm: [], agent: [], utility: [] }),
  /**
   * Policy (`docs/foundation.md` §7): the owner's declarations of what MCP tools do
   * (`ToolKindRule`), so a call to one always needs the owner's own approval. Read loosely, as
   * routing is (`toolKindRules`); a settings change is checked strictly before it is saved.
   */
  policy: z
    .object({
      toolKinds: z.array(z.unknown()).default([]).catch([]),
    })
    .prefault({})
    .catch({ toolKinds: [] }),
  /** Small, cheap model for side jobs (§7.4). */
  utilityModel: z
    .object({
      provider: ProviderChoice.default("auto"),
      model: z.string().nullable().default(null),
      jobs: z
        .object({
          followups: z.boolean().default(true),
          /**
           * @deprecated Superseded by `voice.readAloud.content` (§11.3) and no longer read. Kept
           * so settings files written before it was replaced still load.
           */
          readAloudSummary: z.boolean().default(true),
          sessionTitles: z.boolean().default(true),
          noticeSummaries: z.boolean().default(true),
          /**
           * The "where it got to" summary in a handoff's brief (§9). Off, or without an answer,
           * the brief quotes the source's last reply instead.
           */
          handoffSummaries: z.boolean().default(true),
        })
        .prefault({}),
    })
    .prefault({}),
  /** The model picker (§13). */
  models: z
    .object({
      /**
       * Starred models, listed in this order in the picker's Favourites section. Entries whose
       * model a provider no longer lists are kept (it may come back) but not shown.
       */
      favorites: z.array(ModelRef).default([]),
      /**
       * Model ids left out of the picker, by provider id. A hidden model that is still chosen
       * somewhere (a session, a default, an automation) keeps showing there.
       */
      hidden: z.record(ProviderId, z.array(z.string().min(1))).default({}),
      /**
       * Model ids added by the user, by provider id, merged into the picker after the models
       * the provider lists (a listed id wins). Their effort levels are those of the provider's
       * default model, or none when the provider has no effort levels.
       */
      custom: z.record(ProviderId, CustomModelList).default({}),
      /**
       * The model profile in use (`docs/foundation.md` §5): a file's name in `<home>/profiles`
       * (`<name>.yaml`), or null for the built-in one, which allows everything. Never refused
       * here: a value that isn't a string becomes `INVALID_PROFILE`, and any name is checked
       * where it is used, so a wrong one fails closed instead of resetting the settings file to
       * the allow-everything defaults.
       */
      profile: z.string().nullable().default(null).catch(INVALID_PROFILE),
      /**
       * The owner's own changes to models' capabilities (Settings › Models), on top of probing
       * and the profile. Never refused here either: each entry is checked where they are used
       * (`ModelCapabilityChange`), and one that doesn't parse is left out.
       */
      capabilities: z.array(z.unknown()).default([]).catch([]),
    })
    .prefault({}),
  /** Follow-up prompt chips (§7.5). */
  followups: z
    .object({
      enabled: z.boolean().default(true),
      /** Send immediately on click instead of filling the composer. */
      sendOnClick: z.boolean().default(false),
    })
    .prefault({}),
  /** Voice (§11.3). */
  voice: z
    .object({
      dictation: z
        .object({
          engine: DictationEngine.default("browser"),
          pushToTalkShortcut: z.string().nullable().default(null),
          /**
           * BCP 47 tag such as `en-US`; null is auto (the browser engine follows the browser
           * language, the server engines detect it). English-only Whisper models ignore it.
           */
          language: z.string().nullable().default(null),
          /** Local Whisper: which downloaded model transcribes (§11.3). */
          local: z
            .object({
              model: WhisperModelId.default("base.en"),
            })
            .prefault({}),
        })
        .prefault({}),
      readAloud: z
        .object({
          enabled: z.boolean().default(false),
          engine: z.enum(["browser", "elevenlabs"]).default("browser"),
          voice: z.string().nullable().default(null),
          /** What gets read when a turn finishes (§11.3); see `ReadAloudContent`. */
          content: ReadAloudContent.default("summary"),
          /**
           * Start each message with who it's from ("Orchestrator", "<project> project manager",
           * "<project>, <session title>"), built from the session, never by a model.
           */
          announceSpeaker: z.boolean().default(true),
          onlyWhenUnfocused: z.boolean().default(false),
          quietHours: QuietHours.nullable().default(null),
        })
        .prefault({}),
    })
    .prefault({}),
  /** Image generation for every agent (§12.5). */
  videoGeneration: VideoSettings.prefault({}),
  imageGeneration: z
    .object({
      /** `auto`: Codex when logged in, else the first engine with a key; `none` hides the tool. */
      engine: ImageEngineSetting.default("auto"),
      defaultSize: z.string().default("1024x1024"),
      quality: z.enum(["auto", "low", "medium", "high"]).default("auto"),
      /** Images per day across all projects (0 turns generation off). */
      dailyCap: z.int().nonnegative().default(50),
      /** Overrides by project id. */
      projects: z.record(z.string(), ImageGenerationOverride).default({}),
    })
    .prefault({}),
  notifications: z
    .object({
      toasts: z.boolean().default(true),
      browser: z.boolean().default(false),
      /** A short chime when an agent is blocked on the user (an approval or a question). */
      sound: z.boolean().default(true),
      /**
       * Which inbox categories (`InboxItem.notify`) raise a toast and a desktop notification.
       * Approvals and questions always do while `toasts` / `browser` is on; switched-off
       * categories still land in the inbox. The factory looks after its own activity, so that
       * category is off by default.
       */
      categories: z
        .object({
          needs_you: z.boolean().default(true),
          failure: z.boolean().default(true),
          factory: z.boolean().default(false),
          automation: z.boolean().default(true),
        })
        .prefault({}),
    })
    .prefault({}),
  /** Global factory controls (§10.1). */
  factory: z
    .object({
      /** Stops every project's factory loop and all factory sessions. */
      killSwitch: z.boolean().default(false),
    })
    .prefault({}),
  /**
   * Worktree cleanup (§9). Archiving a session removes its worktree (unless it has uncommitted changes and isn't forced); with `cleanup` on,
   * worktrees of sessions inactive for `afterDays` are removed too, unless the session's pull
   * request is still open or the worktree has uncommitted changes.
   */
  worktrees: z
    .object({
      cleanup: z.boolean().default(true),
      afterDays: z.int().min(1).max(365).default(7),
    })
    .prefault({}),
  /** What Agent Rishi does by itself for sessions; see `SessionsSettings`. */
  sessions: SessionsSettings.prefault({}),
  /** The token saver note in agent system prompts (#602); see `TokenSaverSettings`. */
  tokenSaver: TokenSaverSettings.prefault({}),
  /** The memory (§8.5). */
  memory: z
    .object({
      /** The main switch. Off: no conversation and no agent is given any, nothing new is saved. */
      inConversations: z.boolean().default(true),
      /** Also in agents' briefs, and builders add what they learned. Off: the eval gate found no clear gain (§22). */
      inAgentWork: z.boolean().default(false),
    })
    .prefault({}),
  /** Master switch; individual automations are still off by default (§10). */
  automations: z
    .object({
      enabled: z.boolean().default(true),
    })
    .prefault({}),
  /**
   * Update checks and one-click self-update (§16). Settings saved before `mode` existed had
   * `check: false` to turn checks off; that reads as `mode: "off"`.
   */
  updates: z.preprocess(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      !("mode" in value) &&
      (value as { check?: unknown }).check === false
        ? { mode: "off" }
        : value,
    z
      .object({
        mode: UpdateMode.default("notify"),
      })
      .prefault({}),
  ),
  /** The desktop app (§17). Read by the desktop app only; `agent-rishi` ignores it. */
  desktop: z
    .object({
      /** Start Agent Rishi (in the tray, window hidden) when you log in. */
      launchAtLogin: z.boolean().default(false),
      /** Closing the window keeps Agent Rishi running in the tray / menu bar; Quit really quits. */
      closeToTray: z.boolean().default(true),
      /** Keep the computer from sleeping while an agent is running. */
      keepAwake: z.boolean().default(true),
      /**
       * Show session browsers as native browser views in the app (§17 Phase 2) instead of the
       * screencast. Applies to browsers opened from then on; off falls back to the screencast.
       */
      nativeBrowser: z.boolean().default(true),
    })
    .prefault({}),
  /** First-run setup (§14): set once the user finishes the detection checklist. */
  setup: z
    .object({
      completed: z.boolean().default(false),
      completedAt: z.iso.datetime().nullable().default(null),
    })
    .prefault({}),
});
export type Settings = z.infer<typeof Settings>;
/** Settings as accepted on input: any subset, defaults fill the rest. */
export type SettingsInput = z.input<typeof Settings>;

/** Recursive partial used for `PATCH /api/settings`; validated by re-parsing the merged result. */
export type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;
export type SettingsPatch = DeepPartial<Settings>;

/** Default settings. */
export function defaultSettings(): Settings {
  return Settings.parse({});
}

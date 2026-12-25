import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { providerLoginFolders } from "../policy/provider-logins";

type Env = Readonly<Record<string, string | undefined>>;

/** An agent CLI's own folders: what it must write to work, and what in them it must not. */
interface CliFolders {
  writable: string[];
  protected: Protected[];
  /** What it writes and later runs itself: the sandbox has its own, which goes with its process. */
  own: string[];
}

/** Something in a CLI's folder that stays read-only, and what is put there when it is missing. */
export interface Protected {
  path: string;
  /** The text of a new file; without one it is a folder. */
  text?: string;
}

/** A folder. */
const DIR = undefined;
const JSON_FILE = "{}\n";
const EMPTY = "";
const NO_HOOKS = '{"version":1,"hooks":{}}\n';
/** Cursor CLI refuses a settings file without these. */
const CURSOR_SETTINGS =
  '{"version":1,"editor":{"vimMode":false},"permissions":{"allow":[],"deny":[]}}\n';

/**
 * What each CLI's folder holds that it runs or obeys in every later session, sandboxed or not
 * (settings with hooks, rules, plugins, its own program): read-only. Its sign-in stays writable,
 * since the CLI renews it.
 */
const PROTECTED: Record<string, Record<string, string | undefined>> = {
  claude: {
    "settings.json": JSON_FILE,
    "settings.local.json": JSON_FILE,
    "keybindings.json": '{"bindings":[]}\n',
    "CLAUDE.md": EMPTY,
    hooks: DIR,
    rules: DIR,
    commands: DIR,
    agents: DIR,
    skills: DIR,
    "output-styles": DIR,
    plugins: DIR,
    local: DIR,
  },
  codex: {
    "config.toml": EMPTY,
    ".env": EMPTY,
    "hooks.json": '{"hooks":{}}\n',
    hooks: DIR,
    rules: DIR,
    agents: DIR,
    "AGENTS.md": EMPTY,
    "AGENTS.override.md": EMPTY,
    prompts: DIR,
    skills: DIR,
    plugins: DIR,
    packages: DIR,
  },
  opencode: { bin: DIR },
  gemini: {
    "settings.json": JSON_FILE,
    "trustedFolders.json": JSON_FILE,
    ".env": EMPTY,
    policies: DIR,
    "GEMINI.md": EMPTY,
    extensions: DIR,
    commands: DIR,
    agents: DIR,
    skills: DIR,
    hooks: DIR,
    // Where it keeps the search program it downloads.
    "tmp/bin": DIR,
  },
  cursor: {
    "cli-config.json": CURSOR_SETTINGS,
    "hooks.json": NO_HOOKS,
    hooks: DIR,
    "mcp.json": '{"mcpServers":{}}\n',
    rules: DIR,
    commands: DIR,
    agents: DIR,
    skills: DIR,
    plugins: DIR,
    extensions: DIR,
  },
};

/** The shell state a CLI saves in its folder and runs before each command. */
const OWN: Record<string, string[]> = {
  claude: ["shell-snapshots", "session-env"],
  codex: ["shell_snapshots"],
};

/**
 * Programs and scripts right in a CLI's folder, which its settings may name (a status line, a
 * hook): files that can be run, or are written in a script language.
 */
function programsIn(dir: string): Protected[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const at = path.join(dir, name);
    const stat = statSync(at, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return /^(bin|scripts)$/i.test(name) ? [{ path: at }] : [];
    const runs =
      /\.(sh|bash|zsh|fish|[cm]?[jt]s|py|rb|pl|ps1|cmd|bat|exe)$/i.test(name) ||
      ((stat?.mode ?? 0) & 0o111) !== 0;
    return stat?.isFile() && runs ? [{ path: at, text: EMPTY }] : [];
  });
}

/** The folders of the CLI `provider` runs, for a home and an environment that may move them. */
export function cliFolders(provider: string | undefined, home: string, env: Env): CliFolders {
  const under = (...parts: string[]) => path.join(home, ...parts);
  const folders: Record<string, string[]> = {
    claude: [env.CLAUDE_CONFIG_DIR || under(".claude")],
    codex: [env.CODEX_HOME || under(".codex")],
    opencode: [
      path.join(env.XDG_DATA_HOME || under(".local", "share"), "opencode"),
      path.join(env.XDG_STATE_HOME || under(".local", "state"), "opencode"),
    ],
    gemini: [path.join(env.GEMINI_CLI_HOME || home, ".gemini")],
    cursor: [
      env.CURSOR_CONFIG_DIR || under(".cursor"),
      path.join(env.XDG_CONFIG_HOME || under(".config"), "cursor"),
    ],
  };
  const writable = (provider && folders[provider]) || [];
  const names = Object.entries((provider && PROTECTED[provider]) || {});
  return {
    writable,
    protected: writable.flatMap((dir) => [
      ...names.map(([name, text]) => ({
        path: path.join(dir, name),
        ...(text === undefined ? {} : { text }),
      })),
      ...programsIn(dir),
    ]),
    own: writable.flatMap((dir) =>
      ((provider && OWN[provider]) || []).map((name) => path.join(dir, name)),
    ),
  };
}

/** The GitHub CLI's folder: `git push` over HTTPS signs in through it, so it stays readable. */
const isGitHubCli = (dir: string) => path.basename(dir) === "gh";

/**
 * Credentials in the home that a sandboxed process has no use for: the other agent CLIs'
 * sign-ins, the cloud providers', keyrings and browser profiles. SSH keys, the GitHub CLI's
 * sign-in, `.git-credentials` and `.npmrc` stay readable, since pushing and installing need them.
 */
export function hiddenInHome(home: string, env: Env, own: readonly string[]): string[] {
  const logins = providerLoginFolders({ cwd: home, home, env });
  const claudeJson = path.join(home, ".claude.json");
  const isClaude = own.some(
    (dir) => path.basename(dir) === ".claude" || dir === env.CLAUDE_CONFIG_DIR,
  );
  return [
    ...logins.filter((dir) => !own.includes(dir) && !isGitHubCli(dir)),
    ...(isClaude ? [] : [claudeJson]),
    ...[
      ".aws",
      ".azure",
      ".config/gcloud",
      ".kube",
      ".docker",
      ".gnupg",
      ".netrc",
      ".password-store",
      ".local/share/keyrings",
      ".mozilla",
      ".config/google-chrome",
      ".config/chromium",
      ".config/BraveSoftware",
      ".config/microsoft-edge",
      ".Xauthority",
      ".bash_history",
      ".zsh_history",
    ].map((name) => path.join(home, name)),
  ];
}

/**
 * The package managers' caches, which installs write: a sandbox gets its own in their place, since
 * programs outside it run what is in the user's. What is only used from them (the browsers Agent
 * Rishi itself opens, the package managers Corepack keeps) is shown read-only.
 */
export function caches(home: string, env: Env): { own: string[]; shown: string[] } {
  const cache = env.XDG_CACHE_HOME || path.join(home, ".cache");
  const data = env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return {
    own: [
      cache,
      path.join(data, "pnpm", "store"),
      ...(env.PNPM_HOME ? [path.join(env.PNPM_HOME, "store")] : []),
      path.join(env.XDG_STATE_HOME || path.join(home, ".local", "state"), "pnpm"),
      ...[
        ".npm",
        ".yarn/berry/cache",
        ".bun/install/cache",
        ".cargo/registry",
        ".cargo/git",
        "go/pkg",
        ".gradle/caches",
        ".m2/repository",
      ].map((name) => path.join(home, name)),
    ],
    shown: ["ms-playwright", "puppeteer", "node"].map((name) => path.join(cache, name)),
  };
}

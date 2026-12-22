import path from "node:path";
import { providerLoginFolders } from "../policy/provider-logins";

type Env = Readonly<Record<string, string | undefined>>;

/** An agent CLI's own folders: what it must write to work, and what in them it must not. */
interface CliFolders {
  writable: string[];
  protected: string[];
}

/**
 * What each CLI's folder holds that it runs or obeys in every later session, sandboxed or not
 * (settings with hooks, rules, plugins, its own program): read-only. Its sign-in stays writable,
 * since the CLI renews it.
 */
const PROTECTED: Record<string, string[]> = {
  claude: [
    "settings.json",
    "settings.local.json",
    "CLAUDE.md",
    "hooks",
    "commands",
    "agents",
    "skills",
    "plugins",
    "local",
  ],
  codex: [
    "config.toml",
    "hooks.json",
    "hooks",
    "rules",
    "AGENTS.md",
    "AGENTS.override.md",
    "prompts",
    "skills",
    "plugins",
    "packages",
  ],
  opencode: ["bin"],
  gemini: [
    "settings.json",
    "trustedFolders.json",
    "policies",
    "GEMINI.md",
    "extensions",
    "commands",
    "skills",
    "hooks",
  ],
  cursor: [
    "cli-config.json",
    "hooks.json",
    "hooks",
    "mcp.json",
    "rules",
    "commands",
    "skills",
    "extensions",
  ],
};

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
  const names = (provider && PROTECTED[provider]) || [];
  return {
    writable,
    protected: writable.flatMap((dir) => names.map((name) => path.join(dir, name))),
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

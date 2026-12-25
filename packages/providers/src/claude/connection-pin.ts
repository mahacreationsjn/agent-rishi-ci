import { join } from "node:path";
import { ProviderSessionError } from "../adapter";
import { parseJsonc } from "../util/jsonc";
import { readSmallFile } from "../util/small-file";
import { findGitRoot, mainRepoRoot } from "./notes-dirs";

/**
 * Variables that move a request or the key to another place, weaken what protects it, or choose
 * another credential: a proxy, certificates, Node's own options, a cloud provider, the programs
 * and folders Claude Code starts from. Of its own switches only the limits are harmless.
 */
const MOVES_KEY =
  /^(ANTHROPIC_|CLAUDE_(?!CODE_(MAX_|DISABLE_|ENABLE_|EFFORT))|AWS_|AZURE_|GOOGLE_|GCLOUD_|CLOUD_ML_|VERTEX|NODE_|BUN_|SSL_|OPENSSL_|CURL_|LD_|DYLD_)|PROXY$|_CA_|^(PATH|HOME|USERPROFILE|APPDATA|SHELL|BASH_ENV|ENV|XDG_CONFIG_HOME)$/i;

/**
 * Claude Code reads `env` and `apiKeyHelper` from a project's `.claude/settings.json` and
 * `settings.local.json`, and those outrank the environment Agent Rishi gives it. So a session on
 * an API key connection refuses to start where they would move the key to another address or
 * choose another credential (§7.2). The local file at the main checkout's root counts for its
 * worktrees too. Only these are the repository's; the user's own settings are theirs.
 */
export function assertClaudeEndpointPinned(cwd: string): void {
  const gitRoot = findGitRoot(cwd);
  const files = new Set([
    join(cwd, ".claude", "settings.json"),
    join(cwd, ".claude", "settings.local.json"),
    ...(gitRoot
      ? [gitRoot, mainRepoRoot(gitRoot)].map((dir) => join(dir, ".claude", "settings.local.json"))
      : []),
  ]);
  for (const file of files) {
    const text = readSmallFile(file);
    if (text === undefined) continue;
    const settings = text === null ? undefined : parseJsonc(text);
    if (!settings || typeof settings !== "object") {
      throw refused(`${file} can't be read to check where it sends the key`);
    }
    const s = settings as Record<string, unknown>;
    if (s.apiKeyHelper !== undefined) throw refused(`${file} sets apiKeyHelper`);
    const env = s.env && typeof s.env === "object" ? Object.keys(s.env) : [];
    const moved = env.find((key) => MOVES_KEY.test(key));
    if (moved) throw refused(`${file} sets ${moved}`);
  }
}

function refused(why: string): ProviderSessionError {
  return new ProviderSessionError(
    "connection_auth_overridden",
    `This Claude connection can't run here: ${why}, which would outrank the connection's key or address`,
    "setup",
  );
}

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ProviderSessionError } from "../adapter";
import { parseJsonc } from "../util/jsonc";

/**
 * Claude Code reads `env` and `apiKeyHelper` from a project's `.claude/settings.json` and
 * `settings.local.json`, and those outrank the environment Agent Rishi gives it. So a session on
 * an API key connection refuses to start where they would move the key to another address or
 * choose another credential (§7.2). Only these two files are the repository's; the user's own
 * settings are theirs.
 */
export function assertClaudeEndpointPinned(cwd: string): void {
  for (const name of ["settings.json", "settings.local.json"]) {
    const file = join(cwd, ".claude", name);
    if (!existsSync(file)) continue;
    let settings: unknown;
    try {
      settings = parseJsonc(readFileSync(file, "utf8"));
    } catch {
      settings = undefined;
    }
    if (!settings || typeof settings !== "object") {
      throw refused(`${file} can't be read to check where it sends the key`);
    }
    const s = settings as Record<string, unknown>;
    if (s.apiKeyHelper !== undefined) throw refused(`${file} sets apiKeyHelper`);
    const env = s.env && typeof s.env === "object" ? Object.keys(s.env) : [];
    const moved = env.find((key) => /^(ANTHROPIC_|CLAUDE_CODE_USE_)/i.test(key));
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

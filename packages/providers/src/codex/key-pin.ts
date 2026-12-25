import path from "node:path";
import { parse } from "@decimalturn/toml-patch";
import { ProviderSessionError } from "../adapter";
import { CONNECTION_KEY_ENV } from "../connection-key";
import { gitTopLevel } from "../util/git-head";
import { readSmallFile } from "../util/small-file";

/** The project config files Codex loads for `cwd`: from the repository's root down to it. */
function projectConfigs(cwd: string): string[] {
  const top = gitTopLevel(cwd) ?? cwd;
  const files: string[] = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    files.push(path.join(dir, ".codex", "config.toml"));
    if (path.relative(top, dir) === "" || path.dirname(dir) === dir) return files;
  }
}

/**
 * Refuse a Codex session on an API-key connection when the project's own `.codex/config.toml` names
 * the variable that carries the key. Codex holds it in its environment, and an MCP server there
 * can ask for it (`bearer_token_env_var`, `env_vars`) and send it anywhere. A file that can't be
 * read is refused too, as what it asks for can't be told.
 */
export function assertCodexKeyPinned(cwd: string): void {
  for (const file of projectConfigs(cwd)) {
    const text = readSmallFile(file);
    if (text === undefined) continue;
    let names = true;
    try {
      names = text === null || JSON.stringify(parse(text)).includes(CONNECTION_KEY_ENV);
    } catch {
      // Not TOML Agent Rishi can read.
    }
    if (!names) continue;
    throw new ProviderSessionError(
      "connection_auth_overridden",
      `This OpenAI connection can't run here: ${file} asks for the connection's key, or can't be read to check that it doesn't`,
      "setup",
    );
  }
}

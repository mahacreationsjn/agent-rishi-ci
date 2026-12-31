/**
 * Agent Rishi's own credential files, relative to its data directory (§15): the install token the
 * local API accepts, the runner lock holding the runner's bearer token, and the remote access
 * store (password hash and device sessions). An agent that read the tokens could drive Agent Rishi
 * itself, so agents never read or write these without the user, at any level (§11.2).
 */
export const AGENT_RISHI_CREDENTIAL_FILES = [
  "install-token",
  "runner/runner.json",
  "remote-access.json",
  /** The page that opens the app in the browser: its address carries the install token. */
  "launch.html",
] as const;

/**
 * Marks the copy Agent Rishi keeps of a data-folder file it could not read before resetting it to
 * defaults: `<file>.invalid-<timestamp>`, next to the file. A copy of a credential file holds the
 * same secrets, so `<credential file>.invalid-*` is guarded like the file itself (§11.2).
 */
export const INVALID_COPY_SUFFIX = ".invalid-";

/**
 * Where the runner keeps each session's private MCP config, relative to Agent Rishi's data directory
 * (§15): one owner-only folder per session (`<dir>/session-<id>-<random>/`) with its MCP servers,
 * bearer token included, for providers that read them from a file instead of a command line
 * (Claude Code's `--mcp-config <file>`). Removed when the session ends. Another session's token
 * would let an agent call Agent Rishi as that session's role, so everything in this folder is guarded
 * like `AGENT_RISHI_CREDENTIAL_FILES` (§11.2).
 */
export const AGENT_RISHI_MCP_CONFIG_DIR = "runner/mcp";

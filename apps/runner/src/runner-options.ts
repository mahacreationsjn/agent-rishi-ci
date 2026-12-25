import { existsSync } from "node:fs";
import type { RunnerBackendId } from "@agent-rishi/contracts";
import {
  type ProviderAdapter,
  type ResolvedCommand,
  resolveExecutable,
} from "@agent-rishi/providers";
import type { BrowserManager } from "./browser";
import type { DeltaBatcherOptions } from "./delta-batcher";

export interface StartRunnerOptions {
  /** Agent Rishi data directory; the runner uses `<home>/runner/` and `<home>/wt/`. */
  home: string;
  /** Where this runner runs, reported to the server in `welcome`. Default `local`. */
  backend?: RunnerBackendId;
  /** Load the scripted Fake provider (development and tests). */
  enableFakeProvider?: boolean;
  /** Extra adapters (tests). */
  adapters?: ProviderAdapter[];
  /** Load the real Claude Code, Codex and OpenCode adapters (the runner process does; tests opt in). */
  builtinProviders?: boolean;
  /**
   * Run OpenCode from this executable instead of looking for `opencode` (an install outside
   * PATH, or the fake OpenCode in tests). Loads OpenCode even without the built-ins.
   */
  openCodeExecutable?: string;
  /** Recorded fixtures to serve as Replay providers (tests), registered as `replay-<n>`. */
  replayFixtures?: string[];
  /** Port to listen on (127.0.0.1); 0 = random. */
  port?: number;
  /** Initial MCP proxy upstream (the server's `/mcp`); also set by `runner.configure`. */
  mcpUpstreamUrl?: string;
  /** Version reported in the handshake and lock file. Default `AGENT_RISHI_VERSION` (tests override). */
  version?: string;
  /** On close, also kill leftover descendants of this process (the real runner process). */
  sweepDescendants?: boolean;
  /** Replace the browser engine (tests); by default one `BrowserManager` per runner. */
  browser?: BrowserManager;
  /** Called after `runner.shutdown` or a drain-and-exit closed everything (the CLI exits). */
  onShutdown?: (exitCode: number) => void;
  /** How streamed deltas are batched before they are journaled (tests lengthen the window). */
  deltaBatching?: DeltaBatcherOptions;
  /** How often the runner checks that its lock file still names it. Default 5 s (tests shorten it). */
  lockCheckMs?: number;
  /** How long `close()` waits for sessions to close before ending their processes. Default 10 s. */
  closeGraceMs?: number;
  log?: (message: string) => void;
}

export interface RunningRunner {
  port: number;
  token: string;
  lockFile: string;
  /** Agent-facing MCP proxy URL. */
  mcpUrl: string;
  close(): Promise<void>;
}

/** An `opencode` given by path: a JavaScript file runs with Node.js (a test stand-in). */
export function openCodeCommand(file: string): ResolvedCommand | undefined {
  if (/\.[cm]?js$/i.test(file)) {
    return existsSync(file) ? { kind: "node-script", path: file, script: file } : undefined;
  }
  return resolveExecutable(file);
}

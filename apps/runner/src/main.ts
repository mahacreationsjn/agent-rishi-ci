/**
 * Runner process entry. Started detached by the server:
 *   node main.js --home <dir> [--fake] [--no-builtin] [--replay <fixture.json>] [--mcp-upstream <url>]
 *     [--opencode <path to the opencode executable>] [--backend <local|docker|upstash-box>]
 */
import { parseArgs } from "node:util";
import { RunnerBackendId } from "@agent-rishi/contracts";
import { trustGitFolders } from "@agent-rishi/providers";
import { startRunner } from "./runner";

const { values } = parseArgs({
  options: {
    home: { type: "string" },
    fake: { type: "boolean", default: false },
    /** Skip the real Claude Code / Codex adapters (tests that only use Fake or Replay). */
    "no-builtin": { type: "boolean", default: false },
    /** Serve a recorded fixture as the `replay` provider (repeatable). */
    replay: { type: "string", multiple: true },
    "mcp-upstream": { type: "string" },
    /** Run OpenCode from this executable (an install outside PATH, or the fake in tests). */
    opencode: { type: "string" },
    /** Where this runner runs (a sandbox backend starts it with its own id). Default `local`. */
    backend: { type: "string" },
  },
  allowPositionals: false,
});

const home = values.home ?? process.env.AGENT_RISHI_HOME;
if (!home) {
  console.error("agent-rishi runner: --home or AGENT_RISHI_HOME is required");
  process.exit(2);
}
// Providers start CLIs with no project in a folder there. `agentEnv` keeps it from what they run.
process.env.AGENT_RISHI_HOME = home;
const backend = RunnerBackendId.safeParse(values.backend ?? "local");
if (!backend.success) {
  console.error(`agent-rishi runner: unknown --backend "${values.backend}"`);
  process.exit(2);
}

// For the runner's own git and for everything it starts: agents, terminals, setup scripts.
trustGitFolders(process.env, { home });

const log = (m: string) => console.log(`[${new Date().toISOString()}] ${m}`);

try {
  const runner = await startRunner({
    home,
    backend: backend.data,
    enableFakeProvider: values.fake,
    builtinProviders: !values["no-builtin"],
    replayFixtures: values.replay,
    openCodeExecutable: values.opencode,
    mcpUpstreamUrl: values["mcp-upstream"],
    sweepDescendants: true,
    log,
    onShutdown: (exitCode) => process.exit(exitCode),
  });
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      log(`runner: received ${signal}`);
      // Backstop (#588): exit even if shutdown hangs.
      setTimeout(() => process.exit(1), 60_000).unref();
      void runner.close().then(
        () => process.exit(0),
        (error: unknown) => {
          log(`runner shutdown failed: ${String(error)}`);
          process.exit(1);
        },
      );
    });
  }
} catch (error) {
  log(`failed to start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

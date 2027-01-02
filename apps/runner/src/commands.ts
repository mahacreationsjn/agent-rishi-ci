import type {
  McpLinkResponse,
  RunnerBackendId,
  RunnerCommand,
  RunnerCommandResult,
  RunnerEvent,
} from "@agent-rishi/contracts";
import type { ProviderRegistry } from "@agent-rishi/providers";
import type { BrowserCommandHandlers } from "./browser";
import { type CliUpdateGate, gateOf } from "./cli-update-gate";
import { CommandError } from "./errors";
import {
  createCheckpoint,
  diffCheckpoints,
  listCheckpoints,
  restoreFiles,
} from "./git/checkpoints";
import { checkRepoHealth } from "./git/health";
import * as gitOps from "./git/ops";
import { push } from "./git/push";
import { unpushed } from "./git/unpushed";
import type { Journal } from "./journal";
import type { McpLinkChannel } from "./mcp/link-upstream";
import { listPorts } from "./ports";
import type { ProcessSupervisor } from "./process/supervisor";
import { runProviderCommand } from "./provider-commands";
import type { TerminalHost } from "./pty/terminal-host";
import type { OperationReceipts } from "./receipts";
import { onThisHost, removeClone } from "./remote-host";
import { assertSandbox } from "./sandbox-gate";
import type { SessionHost } from "./session-host";
import type { CheckRunner } from "./workspace/checks";
import type { WorkspaceFsHost } from "./workspace/fs";
import { removeWithLeftovers, stopWithLeftovers } from "./workspace/leftover-processes";
import { prepareWorkspace } from "./workspace/worktree";

/** Everything command handlers need; owned by `startRunner`. */
export interface RunnerCore {
  home: string;
  /** Where this runner runs, reported in `welcome` (`docs/remote-runners.md` §5). */
  backend: RunnerBackendId;
  /** Ephemeral id of this runner process, changing on every restart (§8, F10b). */
  instanceId: string;
  receipts: OperationReceipts;
  version: string;
  journal: Journal;
  host: SessionHost;
  terminals: TerminalHost;
  supervisor: ProcessSupervisor;
  registry: ProviderRegistry;
  cliUpdateGate?: CliUpdateGate;
  /** `browser.*` handlers over the runner's `BrowserManager` (§12.2). */
  browser: BrowserCommandHandlers;
  /** `fs.*` and `transfer.*`: workspace files for a server that doesn't share this disk. */
  files: WorkspaceFsHost;
  /** `check.*`: a session's project checks (§9 Project checks). */
  checks: CheckRunner;
  startedAt: string;
  emit: (event: RunnerEvent) => void;
  /** The runner's log (background work such as emptying the worktree trash). */
  log?: (message: string) => void;
  isDraining: () => boolean;
  drain: (opts: { reason: string; timeoutMs?: number; exitWhenDrained?: boolean }) => void;
  /** Point the MCP proxy at an upstream; returns the agent-facing proxy URL. */
  configureMcp: (upstream: { url: string | null; link: boolean }) => string | null;
  /** An `mcp.response` frame from a server connection, for the proxy's link upstream. */
  mcpResponse: (from: McpLinkChannel, frame: McpLinkResponse) => void;
  /** Exit the process shortly after the current result is sent. */
  shutdown: () => void;
}

type AnyResult = RunnerCommandResult<RunnerCommand["name"]>;

/**
 * Execute one server command (§4.3). Throws `CommandError` for expected failures. A session's
 * command fails with its connection key hidden in the error (`SessionHost.guarded`).
 */
/**
 * Stop a session the way `session.stop` does: its checks, the provider session, its browser
 * context (cookies, tabs) and processes it left in its own worktree.
 */
export async function stopSession(
  core: RunnerCore,
  sessionId: string,
  resumable = false,
): Promise<void> {
  const { host } = core;
  core.checks.cancel(sessionId);
  const ctx = { home: core.home, supervisor: core.supervisor, cwds: () => host.cwds() };
  await stopWithLeftovers({ ...ctx, log: core.log }, sessionId, async () => {
    await host.stop(sessionId, resumable ? "runner_exit" : "stopped");
    await core.browser.closeSession(sessionId);
  });
}

export async function executeCommand(core: RunnerCore, given: RunnerCommand): Promise<AnyResult> {
  const command = onThisHost(given, core);
  if ("sessionId" in command && typeof command.sessionId === "string") {
    return core.host.guarded(command.sessionId, () => runCommand(core, command));
  }
  return runCommand(core, command);
}

async function runCommand(core: RunnerCore, command: RunnerCommand): Promise<AnyResult> {
  const { host, journal, registry, terminals } = core;
  switch (command.name) {
    case "runner.status":
      return {
        sessions: host.list(),
        ptys: terminals.ids(),
        journal: { lastSeq: journal.lastSeq, unacked: journal.unacked },
        draining: core.isDraining(),
        instanceId: core.instanceId,
      };
    case "operation.status": {
      const receipt = core.receipts.get(command.operationId);
      if (!receipt) return { found: false, instanceId: core.instanceId };
      return {
        found: true,
        instanceId: core.instanceId,
        state: receipt.state,
        ...(receipt.resumeToken !== undefined ? { resumeToken: receipt.resumeToken } : {}),
        ...(receipt.error ? { error: receipt.error } : {}),
      };
    }
    case "runner.drain":
      core.drain(command);
      return {};
    case "runner.configure":
      return {
        mcpProxyUrl: core.configureMcp({
          url: command.mcpUpstreamUrl,
          link: command.mcpLink ?? false,
        }),
      };
    case "runner.shutdown":
      core.shutdown();
      return {};
    case "provider.detect":
    case "provider.inspect":
    case "provider.update":
    case "provider.models":
    case "provider.oneShot":
    case "provider.fork":
      return runProviderCommand(core, command);
    // Only the conversations the server names (from its own record) are looked at or hidden.
    case "provider.history.list": {
      const adapter = registry.get(command.providerId);
      if (!adapter?.capabilities().vendorHistory || !adapter.listVendorHistory) {
        throw new CommandError("unsupported", `Provider ${command.providerId} has no own history`);
      }
      return { entries: await adapter.listVendorHistory(command.resumeTokens) };
    }
    case "provider.history.hide": {
      const adapter = registry.get(command.providerId);
      if (!adapter?.capabilities().vendorHistory || !adapter.hideVendorHistory) {
        throw new CommandError("unsupported", `Provider ${command.providerId} has no own history`);
      }
      return adapter.hideVendorHistory(command.resumeTokens);
    }

    case "workspace.prepare":
      if (core.isDraining()) throw new CommandError("draining", "Runner is draining");
      assertSandbox(command.sandbox);
      return prepareWorkspace(command, {
        home: core.home,
        supervisor: core.supervisor,
        emit: core.emit,
      });
    case "workspace.remove":
      return removeWithLeftovers(command, {
        home: core.home,
        supervisor: core.supervisor,
        terminals,
        log: core.log,
      });

    case "workspace.removeClone":
      return removeClone(command, {
        home: core.home,
        supervisor: core.supervisor,
        terminals,
        log: core.log,
      });

    case "session.start":
      if (core.isDraining()) throw new CommandError("draining", "Runner is draining");
      if (command.options.sandbox)
        assertSandbox(command.options.sandbox, registry.get(command.providerId));
      return gateOf(core).track(command.providerId, () => host.start(command));
    case "session.send":
      await host.send(command);
      return {};
    case "session.steer":
      await host.steer(command);
      return {};
    case "session.interrupt":
      await host.interrupt(command.sessionId);
      return {};
    case "session.compact":
      await host.compact(command.sessionId, command.toolKindsDigest, command.operationId);
      return {};
    case "session.respond":
      await host.respond(command);
      return {};
    case "session.configure":
      await host.configure(command);
      return {};
    case "runner.toolKinds":
      await host.setToolKinds(command.rules);
      return {};
    case "session.stop":
      await stopSession(core, command.sessionId, command.resumable);
      return {};

    case "pty.open":
      return terminals.open(command);
    case "pty.input":
      terminals.input(command.ptyId, command.data);
      return {};
    case "pty.resize":
      terminals.resize(command.ptyId, command.cols, command.rows);
      return {};
    case "pty.attach":
      return terminals.attach(command.ptyId);
    case "pty.close":
      await terminals.close(command.ptyId);
      return {};

    case "check.run":
      assertSandbox(command.sandbox);
      return core.checks.run(command);
    case "check.cancel":
      return { cancelled: core.checks.cancel(command.sessionId) };
    case "tests.related.discover":
      assertSandbox(command.sandbox);
      return core.checks.discoverRelated(command);
    case "tests.related.run":
      assertSandbox(command.sandbox);
      return core.checks.runRelated(command);

    case "git.checkpoint": {
      const cp = await createCheckpoint(command.cwd, command.sessionId, command.index);
      const { index, ref, commit } = cp;
      core.emit({ kind: "checkpoint.created", sessionId: command.sessionId, index, ref, commit });
      return { ref: cp.ref, commit: cp.commit };
    }
    case "git.status":
      return gitOps.status(command.cwd);
    case "git.checkHealth":
      return checkRepoHealth(command, core.home);
    case "git.unpushed":
      return unpushed(command.cwd);
    case "git.diff":
      return gitOps.diff(command);
    case "git.branches":
      return gitOps.branches(command);
    case "git.commit":
      return gitOps.commit(command);
    case "git.push":
      return push(command);

    case "checkpoint.list":
      if (command.settled) await host.settled(command.sessionId);
      return { checkpoints: await listCheckpoints(command.cwd, command.sessionId) };
    case "checkpoint.diff":
      return diffCheckpoints(
        command.cwd,
        command.sessionId,
        { index: command.from, commit: command.fromCommit },
        command.to === undefined ? undefined : { index: command.to, commit: command.toCommit },
      );
    case "checkpoint.restoreFiles":
      return restoreFiles(
        command.cwd,
        command.sessionId,
        { index: command.index, commit: command.commit },
        command.paths,
      );

    case "ports.list":
      return { ports: await listPorts(command.probe, command.cwd) };

    case "mcp.test": {
      // Loaded on first use: the MCP client adds about 300 ms to every runner start otherwise.
      const { testMcpServer } = await import("./mcp/server-test");
      return testMcpServer({
        spec: command.spec,
        cwd: command.cwd,
        expandEnv: command.expandEnv,
        stdioEnv: command.stdioEnv,
        timeoutMs: command.timeoutMs,
        clientVersion: core.version,
        supervisor: core.supervisor,
      });
    }

    case "fs.list":
    case "fs.stat":
    case "fs.read":
    case "fs.write":
    case "transfer.open":
    case "transfer.read":
    case "transfer.write":
    case "transfer.close":
      return core.files.execute(command);

    default: {
      // Only `browser.*` commands reach here (checked by the type below).
      const browserCommand: Extract<RunnerCommand, { name: `browser.${string}` }> = command;
      return core.browser.execute(browserCommand);
    }
  }
}

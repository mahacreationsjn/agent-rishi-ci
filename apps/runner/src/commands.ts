import type {
  McpLinkResponse,
  RunnerBackendId,
  RunnerCommand,
  RunnerCommandResult,
  RunnerEvent,
} from "@agent-rishi/contracts";
import {
  FORK_POINT_MISSING,
  OneShotError,
  type ProviderRegistry,
  refreshProcessPath,
} from "@agent-rishi/providers";
import type { BrowserCommandHandlers } from "./browser";
import { CommandError } from "./errors";
import {
  createCheckpoint,
  diffCheckpoints,
  listCheckpoints,
  restoreFiles,
} from "./git/checkpoints";
import * as gitOps from "./git/ops";
import { push } from "./git/push";
import { unpushed } from "./git/unpushed";
import type { Journal } from "./journal";
import type { McpLinkChannel } from "./mcp/link-upstream";
import { listPorts } from "./ports";
import type { ProcessSupervisor } from "./process/supervisor";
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
    case "provider.detect": {
      // A long-lived runner would otherwise keep the PATH it started with; tools installed
      // since then are found, and agents and terminals started afterwards see them too.
      const added = await refreshProcessPath();
      if (added.length > 0) core.log?.(`PATH: picked up ${added.join(", ")}`);
      const ids = command.providerId ? [command.providerId] : undefined;
      // The one detection (Foundation §4.3): each status carries its level, `verified` only
      // once a real check has passed with the login it found.
      const statuses = await registry.detect(ids);
      // A periodic availability check (the factory) only wants to know who is signed in.
      if (command.refreshModels === false) return { statuses };
      // A re-detect (after an install or a login, or "Refresh models") also refreshes model
      // lists; changes reach the server as a `providers` message as well. Listing the models is
      // the real check, so the answer after it can say `verified`.
      const refreshed = registry.refreshModels(ids);
      if (!command.waitForModels) return { statuses };
      await refreshed;
      return { statuses: registry.withLevels(statuses), providers: registry.info() };
    }
    case "provider.models": {
      const adapter = registry.get(command.providerId);
      if (!adapter) {
        throw new CommandError("unknown_provider", `No provider "${command.providerId}"`);
      }
      // Only a provider whose models depend on the project reads its folder.
      if (!adapter.capabilities().projectModels || !adapter.projectModels) {
        return { models: adapter.models(), warnings: [] };
      }
      return adapter.projectModels(command.projectDir, { refresh: command.refresh ?? false });
    }

    case "provider.oneShot": {
      const adapter = registry.get(command.providerId);
      const utility = adapter?.utilityModel?.();
      if (!utility) {
        throw new CommandError(
          "unsupported",
          `Provider ${command.providerId} has no utility model`,
        );
      }
      // A utility job on a provider that can't enforce the owner's tool kinds could reach the
      // user's MCP servers: none runs while any are declared (§7).
      const model = command.model ?? utility.defaultModel;
      try {
        const answer = await host.utilityJob(
          command.providerId,
          command.toolKindsDigest,
          (signal) =>
            utility.runOneShot({
              prompt: command.prompt,
              system: command.system,
              model,
              timeoutMs: command.timeoutMs,
              signal,
            }),
        );
        return {
          text: answer.text,
          model: answer.model || model,
          ...(answer.usage ? { usage: answer.usage } : {}),
        };
      } catch (error) {
        // A job that failed after its CLI reported what it used still counts (§7.4).
        if (!(error instanceof OneShotError) || !error.usage) throw error;
        return { text: "", model: error.model || model, usage: error.usage, failed: error.message };
      }
    }
    case "provider.fork": {
      const adapter = registry.get(command.providerId);
      if (!adapter?.capabilities().fork || !adapter.forkConversation) {
        throw new CommandError("unsupported", `Provider ${command.providerId} cannot fork`);
      }
      host.assertToolKinds(command.toolKindsDigest);
      host.assertEnforced(command.providerId);
      core.receipts?.recordRunning(command.operationId);
      try {
        const resumeToken = await adapter.forkConversation(command.resumeToken, {
          cwd: command.cwd,
          ...(command.upTo ? { upTo: command.upTo } : {}),
        });
        core.receipts?.recordSucceeded(command.operationId, resumeToken);
        return { resumeToken };
      } catch (error) {
        // The conversation no longer holds the fork point: say so, apart from other failures.
        const missing = (error as { code?: unknown }).code === FORK_POINT_MISSING;
        const code = missing ? FORK_POINT_MISSING : "fork_failed";
        const message = (error as Error).message;
        core.receipts?.recordFailed(command.operationId, { code, message });
        throw new CommandError(code, message);
      }
    }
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
      return host.start(command);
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

    case "git.checkpoint": {
      const cp = await createCheckpoint(command.cwd, command.sessionId, command.index);
      const { index, ref, commit } = cp;
      core.emit({ kind: "checkpoint.created", sessionId: command.sessionId, index, ref, commit });
      return { ref: cp.ref, commit: cp.commit };
    }
    case "git.status":
      return gitOps.status(command.cwd);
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

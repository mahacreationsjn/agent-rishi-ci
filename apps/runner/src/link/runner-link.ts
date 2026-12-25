import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  encodeLinkFrame,
  LinkFrameDecoder,
  RUNNER_LINK_MAX_LINE_BYTES,
  RunnerLinkExit,
  type RunnerLinkExitCode,
  type RunnerLock,
} from "@agent-rishi/contracts";
import { provesLock } from "@agent-rishi/providers";
import WebSocket from "ws";
import { readLock } from "../lock";
import { isAlive } from "../process/tree";

export {
  getRunnerStatus,
  type RunnerLockState,
  type RunnerStatusOptions,
  type RunnerStatusReport,
} from "./runner-status";

export interface RunnerLinkOptions {
  /** The runner's data directory; its lock file is `<home>/runner/runner.json`. */
  home: string;
  /** Frames from the server. */
  stdin: Readable;
  /** Frames to the server, and nothing else. */
  stdout: Writable;
  /** The link's own log. */
  stderr: Writable;
  /** Ends the link at once, like killing its process: the socket drops without a goodbye. */
  signal?: AbortSignal;
}

const MAX_MIB = RUNNER_LINK_MAX_LINE_BYTES / (1024 * 1024);

/**
 * `agent-rishi runner-link` (`docs/remote-runners.md` §6): run next to a runner, usually inside a
 * sandbox the server reaches through the backend's own stdio channel (`docker exec -i`). It
 * finds the runner through its lock file, connects to its loopback WebSocket with the lock's
 * token, and splices: each newline-delimited JSON line on stdin becomes one WebSocket message,
 * and each message from the runner one line on stdout. Stdout carries only those frames; logs
 * go to stderr and never contain the token. Resolves with the exit code (`RunnerLinkExit`).
 */
export async function runRunnerLink(opts: RunnerLinkOptions): Promise<RunnerLinkExitCode> {
  const log = (message: string) => {
    opts.stderr.write(`agent-rishi runner-link: ${message}\n`);
  };
  const lock = readLock(join(opts.home, "runner", "runner.json"));
  if (!lock || !isAlive(lock.pid)) {
    log(`no runner is running in ${opts.home}`);
    return RunnerLinkExit.noRunner;
  }
  if (!(await provesLock(lock, 10_000, opts.signal))) {
    if (!opts.signal?.aborted)
      log(`cannot reach the runner on 127.0.0.1:${lock.port}: nothing there proves to be it`);
    return opts.signal?.aborted ? RunnerLinkExit.failed : RunnerLinkExit.noRunner;
  }
  const opened = await connect(lock, opts.signal);
  if ("exit" in opened) {
    if (opened.message) log(opened.message);
    return opened.exit;
  }
  log(`linked to runner ${lock.runnerId} (pid ${lock.pid})`);
  return splice(opened.ws, opts, log);
}

/** An open socket, or how the attempt ended (no message when it was aborted). */
type Opened = { ws: WebSocket } | { exit: RunnerLinkExitCode; message: string | null };

/**
 * Open the runner's WebSocket. Every way the attempt ends settles it once and releases what it
 * holds: a failed or refused attempt drops its socket, and aborting `signal` drops it at once,
 * even while the upgrade is still pending.
 */
function connect(lock: RunnerLock, signal?: AbortSignal): Promise<Opened> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ exit: RunnerLinkExit.failed, message: null });
    const ws = new WebSocket(`ws://127.0.0.1:${lock.port}/runner`, {
      headers: { authorization: `Bearer ${lock.token}` },
    });
    let settled = false;
    const settle = (result: Opened) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if ("exit" in result) ws.terminate();
      resolve(result);
    };
    const onAbort = () => settle({ exit: RunnerLinkExit.failed, message: null });
    signal?.addEventListener("abort", onAbort, { once: true });
    // Kept for the socket's whole life: an `error` without a listener would throw.
    ws.on("error", (error) =>
      settle({
        exit: RunnerLinkExit.noRunner,
        message: `cannot reach the runner on 127.0.0.1:${lock.port}: ${error.message}`,
      }),
    );
    ws.once("unexpected-response", (req, res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      req.destroy();
      settle(
        status === 401 || status === 403
          ? {
              exit: RunnerLinkExit.rejected,
              message: `the runner refused the link (HTTP ${status})`,
            }
          : { exit: RunnerLinkExit.failed, message: `the runner answered HTTP ${status}` },
      );
    });
    ws.once("open", () => settle({ ws }));
  });
}

function splice(
  ws: WebSocket,
  opts: RunnerLinkOptions,
  log: (message: string) => void,
): Promise<RunnerLinkExitCode> {
  const { stdin, stdout, signal } = opts;
  return new Promise((resolve) => {
    let done = false;
    let inputEnded = false;
    let paused = false;

    const finish = (code: RunnerLinkExitCode, message?: string) => {
      if (done) return;
      done = true;
      if (message) log(message);
      stdin.off("data", onInput);
      stdin.off("end", onInputEnd);
      stdin.off("error", onInputError);
      stdout.off("drain", onDrain);
      signal?.removeEventListener("abort", onAbort);
      resolve(code);
    };

    // Server -> runner: one WebSocket text message per frame.
    const decoder = new LinkFrameDecoder({
      onDrop: (reason, bytes) =>
        log(
          reason === "too_large"
            ? `dropped a ${bytes}-byte line from the server (over the ${MAX_MIB} MiB limit)`
            : "dropped a line from the server that is not JSON",
        ),
    });
    const onInput = (chunk: Buffer | string) => {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      for (const message of decoder.push(bytes)) {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
      }
    };
    // The server closed the link: say goodbye to the runner, which keeps running.
    const onInputEnd = () => {
      inputEnded = true;
      if (ws.readyState === WebSocket.OPEN) ws.close(1000, "link closed");
      setTimeout(() => ws.terminate(), 2_000).unref();
    };
    const onInputError = (error: Error) => {
      ws.terminate();
      finish(RunnerLinkExit.failed, `reading from the server failed: ${error.message}`);
    };

    // Runner -> server: one line per message, paused while stdout is full.
    const onDrain = () => {
      paused = false;
      ws.resume();
    };
    ws.on("message", (data, isBinary) => {
      if (isBinary) return log("dropped a binary message from the runner");
      let message: unknown;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return log("dropped a message from the runner that is not JSON");
      }
      const frame = encodeLinkFrame(message);
      if (frame === null) {
        const size = Buffer.byteLength(data.toString());
        return log(
          `dropped a ${size}-byte message from the runner (over the ${MAX_MIB} MiB limit)`,
        );
      }
      if (!stdout.write(frame) && !paused) {
        paused = true;
        ws.pause();
        stdout.once("drain", onDrain);
      }
    });
    ws.on("close", (code, reason) => {
      if (inputEnded) return finish(RunnerLinkExit.closed);
      const why = reason.toString() || `code ${code}`;
      finish(RunnerLinkExit.failed, `the runner closed the link (${why})`);
    });
    ws.on("error", (error) => {
      ws.terminate();
      finish(RunnerLinkExit.failed, `the link to the runner failed: ${error.message}`);
    });

    const onAbort = () => {
      ws.terminate();
      finish(RunnerLinkExit.failed);
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    stdin.on("data", onInput);
    stdin.once("end", onInputEnd);
    stdin.once("error", onInputError);
  });
}

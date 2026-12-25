import { spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface RunnerStartLaunch {
  args: string[];
  cwd: string;
  mode: "bundled" | "tsx-fallback";
}

/**
 * Resolve the node arguments and working directory to start the runner daemon.
 * Never depends on the caller's `process.cwd()`:
 * - Production bundle: uses `runner.js` next to this module.
 * - Unbuilt checkout fallback: resolves `tsx` relative to this package via `createRequire`
 *   and converts URLs via `fileURLToPath` / `pathToFileURL`.
 */
export function resolveRunnerStartLaunch(opts: {
  home: string;
  backend?: string;
  /** Also load the scripted Fake provider (when the server has it on). */
  fake?: boolean;
  moduleUrl?: string;
  preferSource?: boolean;
}): RunnerStartLaunch {
  const moduleUrl = opts.moduleUrl ?? import.meta.url;
  const moduleFile = fileURLToPath(moduleUrl);
  const moduleDir = dirname(moduleFile);
  const runnerArgs = [
    "--home",
    opts.home,
    "--backend",
    opts.backend ?? "wsl",
    ...(opts.fake ? ["--fake"] : []),
  ];

  const runnerJs = join(moduleDir, "runner.js");
  if (!opts.preferSource && existsSync(runnerJs)) {
    return {
      args: [runnerJs, ...runnerArgs],
      cwd: moduleDir,
      mode: "bundled",
    };
  }

  const runnerTs = join(moduleDir, "runner.ts");
  const req = createRequire(moduleFile);
  const tsxEntry = req.resolve("tsx");
  const tsxImportUrl = pathToFileURL(tsxEntry).href;

  return {
    args: ["--import", tsxImportUrl, runnerTs, ...runnerArgs],
    cwd: moduleDir,
    mode: "tsx-fallback",
  };
}

/**
 * `agent-rishi runner-start --home <dir>` (and `runner-link --start`): start the detached runner daemon if not already
 * healthy, keeping stdout clean and sending diagnostics to stderr.
 */
export async function runnerStartCommand(
  home: string,
  opts: { backend?: string; fake?: boolean; timeoutMs?: number } = {},
): Promise<number> {
  const { getRunnerStatus } = await import("@agent-rishi/runner/link");
  const existing = await getRunnerStatus({ home });
  if (existing.status === "running") {
    console.error(`Runner already running (pid ${existing.pid})`);
    return 0;
  }

  const launch = resolveRunnerStartLaunch({ home, backend: opts.backend, fake: opts.fake });
  // Clones, attached files and the runner's token go in here: only this user may look.
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      chmodSync(home, 0o700);
    } catch {
      // Somebody else's folder (a mounted volume): they decided who may open it.
    }
  }
  mkdirSync(join(home, "logs"), { recursive: true });
  const logFd = openSync(join(home, "logs", "runner.log"), "a", 0o600);
  try {
    const child = spawn(process.execPath, launch.args, {
      cwd: launch.cwd,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      windowsHide: true,
    });
    child.unref();
  } finally {
    closeSync(logFd);
  }

  const timeoutMs = opts.timeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await getRunnerStatus({ home });
    if (status.status === "running") {
      console.error(`Runner started (${launch.mode}, pid ${status.pid})`);
      return 0;
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  console.error(`Runner failed to become healthy within ${Math.round(timeoutMs / 1000)}s`);
  return 1;
}

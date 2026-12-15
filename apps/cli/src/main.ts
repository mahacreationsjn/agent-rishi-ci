/**
 * `agent-rishi` CLI (§16): start the server (which ensures the runner) and open the browser.
 *   agent-rishi [--port <n>] [--home <dir>] [--no-open]
 *   agent-rishi doctor [--install]
 *   agent-rishi update [--rollback]
 *   agent-rishi stop
 *   agent-rishi backup
 *   agent-rishi restore [<name>]
 *   agent-rishi password [--generate]
 *   agent-rishi network [on [--loopback-only]|off]
 *   agent-rishi network origin add|remove|list [<https-url>]
 *   agent-rishi runner-link [--home <dir>] [--start [--backend wsl|ssh] [--fake]]
 * Loaded by `cli.ts` once the launcher has picked the version to run. Kept light: the server
 * code (`commands.ts`) loads only for the commands that need it, never for `runner-link`.
 */
import { AGENT_RISHI_VERSION, RunnerLinkExit } from "@agent-rishi/contracts";
import { HELP, type ParsedCli, parseCli } from "./args";
import { homeFromArgs } from "./launcher";

/**
 * `agent-rishi runner-link`: splice this process's stdin and stdout to the runner in `home`
 * (`docs/remote-runners.md` §6). Stdout carries only protocol frames; everything else goes to
 * stderr. Exits with a `RunnerLinkExit` code once the link ends. With `--start` (a WSL or SSH
 * target, §8) the runner is started first when it isn't running, so a link the server opens
 * again after the machine restarted finds one.
 */
async function runnerLinkCommand(home: string, { values, positionals }: ParsedCli) {
  if (positionals.length > 1 || !["wsl", "ssh"].includes(values.backend)) {
    console.error("Usage: agent-rishi runner-link [--home <dir>] [--start [--backend wsl|ssh]]");
    return RunnerLinkExit.usage;
  }
  if (values.start) {
    const { runnerStartCommand } = await import("./runner-start");
    const started = await runnerStartCommand(home, { backend: values.backend, fake: values.fake });
    if (started !== 0) return RunnerLinkExit.noRunner;
  }
  const { runRunnerLink } = await import("@agent-rishi/runner/link");
  const code = await runRunnerLink({
    home,
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
  });
  // Every frame written reaches the server before the process exits.
  await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
  return code;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  let parsed: ParsedCli;
  try {
    parsed = parseCli(args);
  } catch (error) {
    // A usage error (exit 2), told on stderr: `runner-link`'s stdout is for frames only.
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${HELP}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (values.version) {
    console.log(AGENT_RISHI_VERSION);
    return 0;
  }
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (nodeMajor < 24) {
    console.error(`Agent Rishi needs Node.js 24 or newer (found ${process.versions.node}).`);
    return 1;
  }
  if (positionals[0] === "runner-link") {
    return runnerLinkCommand(homeFromArgs(args), parsed);
  }
  if (positionals[0] === "runner-status") {
    if (positionals.length > 1) {
      console.error("Usage: agent-rishi runner-status [--home <dir>]");
      return RunnerLinkExit.usage;
    }
    const { getRunnerStatus } = await import("@agent-rishi/runner/link");
    const report = await getRunnerStatus({ home: homeFromArgs(args) });
    console.log(JSON.stringify(report));
    return report.status === "running" ? 0 : 1;
  }
  if (positionals[0] === "runner-start") {
    if (positionals.length > 1) {
      console.error("Usage: agent-rishi runner-start [--home <dir>]");
      return RunnerLinkExit.usage;
    }
    const { runnerStartCommand } = await import("./runner-start");
    return runnerStartCommand(homeFromArgs(args));
  }
  const { runCommand } = await import("./commands");
  return runCommand(args, parsed);
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);

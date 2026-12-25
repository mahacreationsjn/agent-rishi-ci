import type { GitCredential, RunnerCommandOf, RunnerCommandResult } from "@agent-rishi/contracts";
import { markedCheckout } from "@agent-rishi/providers";
import { CommandError } from "../errors";
import { setConfig, withCleanRepository } from "./clean";
import { git, gitText } from "./exec";
import { currentBranch } from "./ops";

const TIMEOUT = 5 * 60_000;

/** Whether `url` is where the credential goes. */
export function inScope(url: string, credential: GitCredential): boolean {
  try {
    return new URL(url).origin === new URL(credential.scope).origin;
  } catch {
    return false;
  }
}

/** The `owner/repo` a remote's address ends in, lower-cased; undefined without one. */
function repositoryOf(url: string): string | undefined {
  return /([^/:\\]+\/[^/:\\]+?)(?:\.git)?\/*$/.exec(url.trim())?.[1]?.toLowerCase();
}

/**
 * Whether a remote's address is the repository at `wanted`. Over https the server has to be the same
 * one; an ssh address may name it by an alias of the user's own (`git@work:acme/app`).
 */
function isRepository(address: string, wanted: string): boolean {
  if (repositoryOf(address) !== repositoryOf(wanted)) return false;
  if (!/^https?:/i.test(address)) return true;
  try {
    return new URL(address).host === new URL(wanted).host;
  } catch {
    return false;
  }
}

/** Make the local branch follow `branch` on `remote`, as `git push -u` does. */
function follow(cwd: string, local: string, remote: string, branch: string): Promise<void> {
  return setConfig(cwd, [
    [`branch.${local}.remote`, remote],
    [`branch.${local}.merge`, `refs/heads/${branch}`],
  ]);
}

/**
 * `git.push`: the current branch, or `HEAD` to another one. The branch goes as a full ref after
 * `--`: `HEAD` can name one that reads as an option (`--mirror`).
 */
export async function push(
  cmd: RunnerCommandOf<"git.push">,
): Promise<RunnerCommandResult<"git.push">> {
  const { cwd, credential } = cmd;
  const remote = cmd.remote ?? "origin";
  const current = await currentBranch(cwd);
  const branch = cmd.branch ?? current;
  if (!branch) throw new CommandError("detached_head", "Cannot push a detached HEAD");
  if (remote.startsWith("-") || branch.startsWith("-")) {
    throw new CommandError("bad_ref", `Cannot push ${branch} to ${remote}: a name starts with "-"`);
  }
  const source = current ? `refs/heads/${current}` : "HEAD";
  const target = `refs/heads/${branch}`;
  const upstream = cmd.setUpstream !== false && current !== null;
  const configured =
    credential || cmd.repository
      ? await gitText(cwd, ["remote", "get-url", "--push", remote]).catch(() => "")
      : "";
  const url = credential && cmd.repository ? cmd.repository : configured;
  if (cmd.repository && !isRepository(configured, cmd.repository)) {
    throw new CommandError(
      "wrong_remote",
      `${remote} is set to push somewhere else than ${repositoryOf(cmd.repository)}, the project's repository`,
    );
  }
  if (credential && inScope(url, credential)) {
    const commit = await gitText(cwd, ["rev-parse", "--verify", `${source}^{commit}`]);
    const tracking = `refs/remotes/${remote}/${branch}`;
    // What the lease is on: the remote's branch as this clone last saw it, or none.
    const seen = await gitText(cwd, ["rev-parse", "--verify", "--quiet", tracking]).catch(() => "");
    const lease = cmd.forceWithLease ? [`--force-with-lease=${target}:${seen}`] : [];
    await withCleanRepository(cwd, (dir) =>
      git(dir, ["push", ...lease, "--", url, `${commit}:${target}`], {
        timeoutMs: TIMEOUT,
        credential,
      }),
    );
    await git(cwd, ["update-ref", tracking, commit]);
    if (upstream) await follow(cwd, current, remote, branch);
    return { remote, branch };
  }
  const marked = markedCheckout(cwd) !== undefined;
  const args = ["push"];
  // It would put a new settings file in place (`setConfig`).
  if (cmd.setUpstream !== false && !marked) args.push("-u");
  if (cmd.forceWithLease) args.push("--force-with-lease");
  await git(cwd, [...args, "--", remote, `${source}:${target}`], {
    timeoutMs: TIMEOUT,
    hooks: true,
  });
  if (upstream && marked) await follow(cwd, current, remote, branch);
  return { remote, branch };
}

import type { GitHubRepo, GithubAuthorAssociation } from "@agent-rishi/contracts";
import { ServiceError } from "../errors";
import type { GithubClient } from "./client";

/**
 * Whether a member or collaborator may really write to the repository (§9, §10.1). GitHub calls
 * everyone in the owning organization a `member` and everyone invited a `collaborator`, also with
 * read access only, so on their own these say nothing about trust. Everything that reads an
 * author's association from GitHub passes it through here first: a member or collaborator without
 * write access comes out as `none`.
 */

/** How long a login's answer is kept: a person who loses access isn't trusted for long. */
const KEPT_MS = 5 * 60_000;

type RepoName = Pick<GitHubRepo, "owner" | "repo">;

interface Answer {
  writes: boolean;
  at: number;
}

/** Answers per client, so another account's or server's are never mixed in. */
const answers = new WeakMap<GithubClient, Map<string, Answer>>();

/**
 * `association`, or `none` when it is a member's or collaborator's and GitHub doesn't confirm
 * write access for `login`. Fails when GitHub can't be read, so nobody is trusted on a guess.
 */
export async function confirmedAssociation(
  client: GithubClient,
  repo: RepoName,
  login: string | null,
  association: GithubAuthorAssociation,
): Promise<GithubAuthorAssociation> {
  if (association !== "member" && association !== "collaborator") return association;
  if (!login) return "none";
  return (await canWrite(client, repo, login)) ? association : "none";
}

async function canWrite(client: GithubClient, repo: RepoName, login: string): Promise<boolean> {
  const known = answers.get(client) ?? new Map<string, Answer>();
  answers.set(client, known);
  const key = `${repo.owner}/${repo.repo}/${login}`.toLowerCase();
  const kept = known.get(key);
  if (kept && Date.now() - kept.at < KEPT_MS) return kept.writes;
  const writes = await readPermission(client, repo, login);
  known.set(key, { writes, at: Date.now() });
  return writes;
}

async function readPermission(
  client: GithubClient,
  { owner, repo }: RepoName,
  login: string,
): Promise<boolean> {
  try {
    const { data } = await client.run((o) =>
      o.rest.repos.getCollaboratorPermissionLevel({ owner, repo, username: login }),
    );
    // GitHub reports the maintain role as `write` and the triage role as `read`.
    return data.permission === "admin" || data.permission === "write";
  } catch (error) {
    // Not a collaborator, or Agent Rishi's own account may not ask: not confirmed.
    if (error instanceof ServiceError && (error.status === 404 || error.status === 403)) {
      return false;
    }
    throw error;
  }
}

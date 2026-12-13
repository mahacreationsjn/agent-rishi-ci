import type { ChecksState, GithubAuthorAssociation } from "@agent-rishi/contracts";

/** What the default branch has that a PR's head doesn't (`FactoryGithub.mainSince`). */
export interface MainSince {
  /** Commits on the default branch since the PR's merge base (0: up to date). */
  behind: number;
  /** Files those commits changed (old paths of renames included). */
  files: string[];
  /** False when GitHub's list stops short (it lists at most 300 files), so `files` may miss some. */
  complete: boolean;
}

/** Commit-level CI state, for watching main after a merge. */
export type CommitChecks = ChecksState;

/** A commit on the default branch and its CI. */
export interface MainHead {
  sha: string;
  checks: CommitChecks;
  /** Names of the checks that failed on it. */
  failed: string[];
}

/** Evidence attached to a PR (or its issue) through `attach_evidence`. */
export interface PrEvidence {
  /** Screenshots or other images. */
  screenshots: boolean;
  /** Raw test output (`attach_evidence` with `testOutput`). */
  testOutput: boolean;
}

/** Who opened an issue, fresh from GitHub. */
export interface IssueAuthor {
  login: string | null;
  /** Their relation to the repository (`owner`, `member` and `collaborator` have write access). */
  association: GithubAuthorAssociation;
}

/** Who wrote a comment or a review on an issue or pull request, fresh from GitHub. */
export type Commenter = IssueAuthor;

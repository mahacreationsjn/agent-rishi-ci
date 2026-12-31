import type {
  ChecksState,
  GitHubPrRef,
  GithubAuthorAssociation,
  Mergeable,
  PrMergeState,
  QualityPatchInput,
  TestPatchInput,
} from "@agent-rishi/contracts";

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
export interface Commenter extends IssueAuthor {
  /** What the comment says, with the id of the comment (`c` conversation, `r` review, `i` review comment on a line). */
  id?: string;
  body?: string;
  /** Where on a pull request a review comment sits. */
  path?: string;
}

/** Details extracted from a failing CI check / GitHub Actions job log. */
export interface CiFailureInfo {
  /** Name of the check run or commit status. */
  check: string;
  /** Name of the failing job inside the workflow run, when known. */
  job: string | null;
  /** Link to the workflow run or job. */
  url: string | null;
  /** Lower-cased conclusion (`failure`, `timed_out`, `action_required`, ...). */
  conclusion: string;
  /** Failing test names extracted from the log, if any. */
  failingTests: string[];
  /** Primary error line extracted from the log, if any. */
  error: string | null;
  /** Redacted excerpt of up to ~60 lines around the failure; null when unreadable. */
  excerpt: string | null;
  /** True when the log was longer than the excerpt. */
  truncated?: boolean;
  /** Why the log could not be read; null when it was read. */
  logError: string | null;
}

/** A check run or status that ended without a code failure (cancelled, startup failure, error). */
export interface CiRerunCheck {
  name: string;
  conclusion: string;
  url: string | null;
}

/** A pull request as the merge checks read it. */
export interface FactoryPr {
  ref: GitHubPrRef;
  title: string;
  body: string;
  headSha: string | null;
  headBranch: string;
  /** The branch it merges into. */
  baseBranch: string;
  /** Combined state of CI on the head commit. */
  checks: ChecksState;
  failedChecks: string[];
  /** Structured details and redacted log excerpts for real-failed checks. */
  failedCheckDetails?: CiFailureInfo[];
  /** Checks that ended without a code failure (cancelled, startup_failure, error). */
  rerunChecks?: CiRerunCheck[];
  /** Count of checks still genuinely running (`queued`, `in_progress`, `pending`, `expected`). */
  pendingChecks?: number;
  /**
   * Whether it merges cleanly into its base. GitHub runs no `pull_request` workflows while it
   * is `conflicting`, so no CI reports until the author resolves the conflicts.
   */
  mergeable: Mergeable;
  /**
   * GitHub's detailed merge state (`PrMergeState`): `behind` means branch protection requires
   * the PR to be up to date before it merges. Absent: unknown.
   */
  mergeState?: PrMergeState;
  additions: number;
  deletions: number;
  files: string[];
  /**
   * How many files GitHub counts as changed; more than `files.length` past its 3000-file list.
   * Absent: `files` is the whole list.
   */
  changedFiles?: number;
  /** Other paths it changes: those renamed files had before (they count as changed too). */
  renamedFrom?: string[];
  /**
   * Added + deleted lines per file, when GitHub reports them; `previousPath` is a renamed or
   * copied file's old path.
   */
  fileLines?: Array<{ path: string; previousPath?: string; lines: number }>;
  /**
   * Fingerprint of what the PR at `headSha` itself changes (`prDiffKey`, read pinned to that
   * commit): the same on a head that only brought the default branch in, so the approval
   * carries over (`approval.ts`). Null when it can't be told; absent when not read.
   */
  diffKey?: string | null;
  /** Unified patches for changed test files (`tests` integrity gate). */
  testPatches?: TestPatchInput[];
  /** GitHub didn't give the diff: the patches are missing, not empty. */
  diffUnread?: boolean;
  qualityPatches?: QualityPatchInput[];
}

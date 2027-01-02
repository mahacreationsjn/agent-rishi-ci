import type { GithubCheck } from "@agent-rishi/contracts";
import { errorMessage } from "../errors";
import type { GithubService } from "../github/github-service";
import {
  extractFailureExcerpt,
  isNonFailureConclusion,
  isRealFailureConclusion,
  parseActionsUrl,
  redactCiText,
} from "./ci-logs";
import type { CiFailureInfo, CiRerunCheck } from "./github-port-types";

/**
 * Reading failing GitHub Actions job logs for a pull request's head commit checks, including
 * runs in another repository on GitHub that the user's `gh` sign-in can read. Uses only the
 * existing Octokit client (no new dependency, no wider GitHub permission).
 */

const MAX_JOBS_READ = 3;
/** Maximum raw job log size processed (tail kept when larger, to preserve failure + summary). */
export const MAX_RAW_LOG_BYTES = 2 * 1024 * 1024;
/** Maximum number of finished job log extracts kept in memory. */
export const MAX_CACHED_JOB_LOGS = 200;

interface CachedJobResult {
  detail?: CiFailureInfo;
  timedOutBeforeStart?: boolean;
  url: string | null;
}

const defaultJobCache = new Map<string, CachedJobResult>();

function cacheKey(owner: string, repo: string, jobId: number): string {
  return `${owner.toLowerCase()}/${repo.toLowerCase()}#${jobId}`;
}

function cacheGet(cache: Map<string, CachedJobResult>, key: string): CachedJobResult | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  // Refresh LRU order.
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function cacheSet(cache: Map<string, CachedJobResult>, key: string, value: CachedJobResult): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_CACHED_JOB_LOGS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Clear the module-level finished job log cache (for tests). */
export function clearJobLogCache(): void {
  defaultJobCache.clear();
}

/**
 * Re-run all failed jobs and their dependent jobs in a GitHub Actions workflow run
 * (`POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs`).
 */
export async function rerunFailedJobs(
  github: GithubService,
  projectId: string,
  runId: number,
): Promise<void> {
  const { owner, repo } = github.githubRepo(projectId);
  await github.client.run((o) =>
    o.request("POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs", {
      owner,
      repo,
      run_id: runId,
    }),
  );
}

interface JobInfo {
  id: number;
  name: string;
  html_url?: string | null;
  conclusion?: string | null;
  steps?: Array<{ name?: string; status?: string; started_at?: string | null }>;
}

/** True when a timed-out job never started running any step (an infrastructure/runner timeout). */
function timedOutBeforeStart(job: JobInfo): boolean {
  if ((job.conclusion ?? "").toLowerCase() !== "timed_out") return false;
  const steps = job.steps ?? [];
  if (steps.length === 0) return true;
  return steps.every((s) => !s.started_at || s.status === "queued");
}

function logBodyToText(data: unknown, maxBytes = MAX_RAW_LOG_BYTES): string {
  if (typeof data === "string") {
    if (Buffer.byteLength(data, "utf8") <= maxBytes) return data;
    const buf = Buffer.from(data, "utf8");
    return buf.subarray(buf.length - maxBytes).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    const view = Buffer.from(data);
    return (view.length > maxBytes ? view.subarray(view.length - maxBytes) : view).toString("utf8");
  }
  if (ArrayBuffer.isView(data)) {
    const view = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return (view.length > maxBytes ? view.subarray(view.length - maxBytes) : view).toString("utf8");
  }
  const text = String(data ?? "");
  return text.length > maxBytes ? text.slice(text.length - maxBytes) : text;
}

function knownSecretsOf(github: GithubService): readonly string[] {
  const candidate = github as GithubService & { knownSecretValues?: () => readonly string[] };
  return typeof candidate.knownSecretValues === "function" ? candidate.knownSecretValues() : [];
}

async function readJobLog(
  github: GithubService,
  owner: string,
  repo: string,
  jobId: number,
  known: readonly string[],
): Promise<{ text: string } | { error: string }> {
  try {
    const res = await github.client.run((o) =>
      o.request("GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs", {
        owner,
        repo,
        job_id: jobId,
      }),
    );
    return { text: logBodyToText(res.data) };
  } catch (error) {
    return {
      error: `log could not be read (${redactCiText(errorMessage(error), known).slice(0, 160)})`,
    };
  }
}

export interface ClassifiedChecks {
  failedChecks: string[];
  failedCheckDetails: CiFailureInfo[];
  rerunChecks: CiRerunCheck[];
}

/**
 * Split a PR head commit's checks into real failures (with extracted, redacted log excerpts)
 * and non-failure runs (cancelled, startup_failure, error, or timed out before starting).
 * Finished job extracts are cached once per job ID (bounded LRU; raw logs are never retained).
 */
export async function readCheckFailures(
  github: GithubService,
  checks: readonly GithubCheck[],
  cache: Map<string, CachedJobResult> = defaultJobCache,
): Promise<ClassifiedChecks> {
  const known = knownSecretsOf(github);
  const failedChecks: string[] = [];
  const failedCheckDetails: CiFailureInfo[] = [];
  const rerunChecks: CiRerunCheck[] = [];

  for (const check of checks) {
    const conclusion = check.conclusion?.toLowerCase() ?? null;
    if (!conclusion) continue;
    if (isNonFailureConclusion(conclusion)) {
      rerunChecks.push({ name: check.name, conclusion, url: check.url });
      continue;
    }
    if (!isRealFailureConclusion(conclusion)) continue;

    const target = parseActionsUrl(check.url);
    if (!target) {
      failedChecks.push(check.name);
      failedCheckDetails.push({
        check: check.name,
        job: null,
        url: check.url,
        conclusion,
        failingTests: [],
        error: null,
        excerpt: null,
        logError: check.url
          ? "log could not be read (not a GitHub Actions URL)"
          : "log could not be read (no run link)",
      });
      continue;
    }

    // Fast path: when the URL names a specific job ID we already extracted, skip both API calls.
    if (target.jobId !== null) {
      const cached = cacheGet(cache, cacheKey(target.owner, target.repo, target.jobId));
      if (cached) {
        if (cached.timedOutBeforeStart) {
          rerunChecks.push({
            name: check.name,
            conclusion: "timed_out_before_start",
            url: cached.url ?? check.url,
          });
        } else if (cached.detail) {
          failedChecks.push(check.name);
          failedCheckDetails.push({ ...cached.detail, check: check.name });
        }
        continue;
      }
    }

    let jobs: JobInfo[] = [];
    if (target.jobId !== null) {
      try {
        const res = await github.client.run((o) =>
          o.rest.actions.getJobForWorkflowRun({
            owner: target.owner,
            repo: target.repo,
            job_id: target.jobId as number,
          }),
        );
        jobs = [res.data as JobInfo];
      } catch {
        jobs = [{ id: target.jobId, name: check.name, html_url: check.url, conclusion }];
      }
    } else {
      try {
        const res = await github.client.run((o) =>
          o.rest.actions.listJobsForWorkflowRun({
            owner: target.owner,
            repo: target.repo,
            run_id: target.runId,
            per_page: 100,
          }),
        );
        jobs = (res.data.jobs as JobInfo[]).filter((j) =>
          isRealFailureConclusion(j.conclusion ?? null),
        );
      } catch (error) {
        failedChecks.push(check.name);
        failedCheckDetails.push({
          check: check.name,
          job: null,
          url: check.url,
          conclusion,
          failingTests: [],
          error: null,
          excerpt: null,
          logError: `log could not be read (${redactCiText(errorMessage(error), known).slice(0, 160)})`,
        });
        continue;
      }
    }

    if (jobs.length === 0) {
      failedChecks.push(check.name);
      failedCheckDetails.push({
        check: check.name,
        job: null,
        url: check.url,
        conclusion,
        failingTests: [],
        error: null,
        excerpt: null,
        logError: "log could not be read (no failing job found)",
      });
      continue;
    }

    // Jobs that timed out before starting any step are not code failures.
    if (jobs.every(timedOutBeforeStart)) {
      for (const job of jobs) {
        cacheSet(cache, cacheKey(target.owner, target.repo, job.id), {
          timedOutBeforeStart: true,
          url: job.html_url ?? check.url,
        });
      }
      rerunChecks.push({ name: check.name, conclusion: "timed_out_before_start", url: check.url });
      continue;
    }

    failedChecks.push(check.name);
    for (const job of jobs.slice(0, MAX_JOBS_READ)) {
      if (timedOutBeforeStart(job)) continue;
      const key = cacheKey(target.owner, target.repo, job.id);
      const cached = cacheGet(cache, key);
      if (cached?.detail) {
        failedCheckDetails.push({ ...cached.detail, check: check.name });
        continue;
      }
      const log = await readJobLog(github, target.owner, target.repo, job.id, known);
      const url = job.html_url ?? check.url;
      if ("error" in log) {
        failedCheckDetails.push({
          check: check.name,
          job: job.name,
          url,
          conclusion: (job.conclusion ?? conclusion).toLowerCase(),
          failingTests: [],
          error: null,
          excerpt: null,
          logError: log.error,
        });
      } else {
        const extracted = extractFailureExcerpt(log.text, { known });
        const detail: CiFailureInfo = {
          check: check.name,
          job: job.name,
          url,
          conclusion: (job.conclusion ?? conclusion).toLowerCase(),
          failingTests: extracted.failingTests,
          error: extracted.error,
          excerpt: extracted.excerpt,
          truncated: extracted.truncated,
          logError: null,
        };
        cacheSet(cache, key, { detail, url });
        failedCheckDetails.push(detail);
      }
    }
  }

  return { failedChecks, failedCheckDetails, rerunChecks };
}

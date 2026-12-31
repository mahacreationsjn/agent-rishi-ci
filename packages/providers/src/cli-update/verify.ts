import type { CliVerificationProof, ProviderStatus } from "@agent-rishi/contracts";

export interface PostUpdateVerifyInput {
  displayName: string;
  previousStatus: ProviderStatus | null;
  nextStatus: ProviderStatus;
  /** Whether the post-update model list refresh succeeded. */
  modelsOk: boolean;
  /** Error text from the model list refresh, if it failed. */
  modelsError?: string | null;
}

export interface PostUpdateVerifyResult {
  ok: boolean;
  proof?: CliVerificationProof;
  authOk: boolean | null;
  modelsOk: boolean;
  message: string;
}

/**
 * Errors that indicate a transient/environmental failure rather than a broken CLI binary:
 * network loss, DNS, timeouts, HTTP 5xx, rate limits, or provider usage limits.
 */
const INCONCLUSIVE_RE =
  /\b(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|fetch failed|network|offline|timed? ?out|rate[ -]?limit|usage[ -]?limit|quota|429|5\d\d|service unavailable|overloaded|try again later)\b/i;

export function isInconclusiveError(text: string | null | undefined): boolean {
  return !!text && INCONCLUSIVE_RE.test(text);
}

/**
 * Strictly classify a post-update detection + model refresh:
 * - **Proven broken** (`proof: "broken"`): CLI is missing / broken / fails to start / reports no
 *   usable version / fails its local protocol check (`version_unsupported`, `broken_install`), OR
 *   definitively reports signed out (`loggedIn === false`) when it was definitively signed in
 *   (`loggedIn === true`) before the update.
 * - **Inconclusive** (`proof: "inconclusive"`): sign-in or model check failed due to network,
 *   timeout, rate limit, usage limit, or unknown login state (`loggedIn === null`). Keeps the new
 *   version and never puts it on the skip list.
 */
export function classifyPostUpdate(input: PostUpdateVerifyInput): PostUpdateVerifyResult {
  const { displayName, previousStatus, nextStatus, modelsOk, modelsError } = input;
  const ver = nextStatus.version ?? "(unknown version)";
  const issue = (code: ProviderStatus["issues"][number]["code"]) =>
    nextStatus.issues.find((i) => i.code === code);

  // 1. CLI didn't install, won't start, or reports no usable version.
  const broken = issue("broken_install") ?? issue("not_installed");
  if (!nextStatus.installed || broken) {
    return {
      ok: false,
      proof: "broken",
      authOk: null,
      modelsOk,
      message: `${displayName} failed to start after updating${broken ? `: ${broken.message}` : "."}`,
    };
  }
  if (!nextStatus.version) {
    return {
      ok: false,
      proof: "broken",
      authOk: null,
      modelsOk,
      message: `${displayName} reported no usable version after updating.`,
    };
  }

  // 2. Unsupported version or local ACP/server protocol check failure.
  const unsupported = issue("version_unsupported");
  if (!nextStatus.supported || unsupported) {
    // Only mark inconclusive if the message clearly blames network/timeout/rate-limit.
    const msg = unsupported?.message ?? `${displayName} ${ver} is not supported.`;
    if (isInconclusiveError(msg)) {
      return {
        ok: false,
        proof: "inconclusive",
        authOk: nextStatus.loggedIn,
        modelsOk,
        message: `Updated ${displayName} to ${ver}, but couldn't verify it yet (${msg}). Will check again later.`,
      };
    }
    return {
      ok: false,
      proof: "broken",
      authOk: nextStatus.loggedIn,
      modelsOk,
      message: `${displayName} ${ver} did not pass compatibility checks: ${msg}`,
    };
  }

  // 3. Definitively signed out when it was definitively signed in before the update.
  if (previousStatus?.loggedIn === true && nextStatus.loggedIn === false) {
    return {
      ok: false,
      proof: "broken",
      authOk: false,
      modelsOk,
      message: `${displayName} ${ver} reported signed out after updating (was signed in before).`,
    };
  }

  // 4. Sign-in could not be checked (`loggedIn === null` / `detect_failed`).
  const detectFailed = issue("detect_failed");
  if (nextStatus.loggedIn === null || detectFailed) {
    const why = detectFailed?.message ?? "login status could not be checked";
    return {
      ok: false,
      proof: "inconclusive",
      authOk: null,
      modelsOk,
      message: `Updated ${displayName} to ${ver}, but couldn't verify sign-in yet (${why}). Will check again later.`,
    };
  }

  // 5. Model list check failed.
  if (!modelsOk) {
    const why = modelsError ?? "model list could not be loaded";
    return {
      ok: false,
      proof: "inconclusive",
      authOk: nextStatus.loggedIn,
      modelsOk: false,
      message: `Updated ${displayName} to ${ver}, but couldn't refresh models yet (${why}). Will check again later.`,
    };
  }

  return {
    ok: true,
    authOk: nextStatus.loggedIn,
    modelsOk: true,
    message: `Updated ${displayName} to ${ver} and refreshed models.`,
  };
}

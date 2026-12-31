import { NPM_REGISTRY, registryUrl } from "../util/registry-install";

export interface CliRegistryOptions {
  /** Registry base URL (default `npm_config_registry`, then `https://registry.npmjs.org`). */
  registry?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 5_000;

/**
 * Fetch `dist-tags.latest` for an official npm package name. Sends only the package name — no
 * machine ids, tokens or usage data. Throws on network/HTTP/parse errors.
 */
export async function fetchCliLatestVersion(
  npmPackage: string,
  opts: CliRegistryOptions = {},
): Promise<string> {
  const base = opts.registry ? opts.registry.replace(/\/+$/, "") : registryUrl(undefined);
  const doFetch = opts.fetch ?? fetch;
  const encoded = npmPackage.startsWith("@")
    ? npmPackage.replace("/", "%2f")
    : encodeURIComponent(npmPackage);
  const url = `${base || NPM_REGISTRY}/-/package/${encoded}/dist-tags`;
  const res = await doFetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`registry answered ${res.status} for ${npmPackage}`);
  const body = (await res.json()) as { latest?: unknown };
  if (typeof body.latest !== "string" || !body.latest.trim()) {
    throw new Error(`registry returned no latest version for ${npmPackage}`);
  }
  return body.latest.trim();
}

/**
 * Quiet wrapper around `fetchCliLatestVersion`: returns `{ latest, error }` and never throws.
 */
export async function checkCliLatestVersion(
  npmPackage: string,
  opts: CliRegistryOptions = {},
): Promise<{ latest: string | null; error: string | null }> {
  try {
    return { latest: await fetchCliLatestVersion(npmPackage, opts), error: null };
  } catch (error) {
    return { latest: null, error: error instanceof Error ? error.message : String(error) };
  }
}

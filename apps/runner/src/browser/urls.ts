import { CommandError } from "../errors";

const ALLOWED_SCHEMES = new Set(["http:", "https:", "data:"]);

/**
 * Validate and normalize a URL for navigation. A bare `host[:port][/path]` gets `http://`;
 * everything but web pages, `data:` and the blank page is refused: `file:` would read any file of
 * the user's (this Chromium runs outside the agents' sandbox and permission rules), and
 * `javascript:` and browser-internal schemes (`edge://`, `chrome://`, `about:version`) more.
 */
export function normalizeUrl(input: string): string {
  const raw = input.trim();
  if (raw === "") throw new CommandError("invalid_url", "URL is empty");
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^[^/:]+:\d+(\/|$)/.test(raw);
  const candidate = hasScheme ? raw : `http://${raw}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new CommandError("invalid_url", `Not a valid URL: ${input}`);
  }
  if (!ALLOWED_SCHEMES.has(url.protocol) && url.href !== "about:blank") {
    throw new CommandError(
      "invalid_url",
      url.protocol === "file:"
        ? "The browser doesn't open files (file://). Serve the folder on localhost and open that address"
        : `URL scheme ${url.protocol} is not allowed`,
    );
  }
  return url.href;
}

/** URL of a local dev server on `port`. */
export function devServerUrl(port: number, path = "/"): string {
  return `http://localhost:${port}${path.startsWith("/") ? path : `/${path}`}`;
}

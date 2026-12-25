import { PAGE_KEY_FRAGMENT, PAGE_KEY_HEADER } from "@agent-rishi/contracts";

/**
 * This page's half of being signed in (§15): the server takes the cookie, which browsers show to
 * every port of this host, only together with this key, which this origin's storage alone holds.
 */
const STORED_AS = "agent-rishi.page-key";
/** For a browser that lets the page store nothing: signed in until the page is left. */
let held: string | null = null;

export function pageKey(): string | null {
  try {
    return localStorage.getItem(STORED_AS) ?? held;
  } catch {
    return held;
  }
}

export function savePageKey(key: string | null): void {
  held = key;
  try {
    if (key) localStorage.setItem(STORED_AS, key);
    else localStorage.removeItem(STORED_AS);
  } catch {
    // Held in memory only.
  }
}

/** The headers that show the key on an `/api` request. */
export function pageKeyHeaders(): Record<string, string> {
  const key = pageKey();
  return key ? { [PAGE_KEY_HEADER]: key } : {};
}

/** Take the key that a sign-in link left in the page's address, and clear it from there. */
export function takePageKey(): void {
  const key = new URLSearchParams(location.hash.slice(1)).get(PAGE_KEY_FRAGMENT);
  if (!key) return;
  savePageKey(key);
  history.replaceState(history.state, "", `${location.pathname}${location.search}`);
}

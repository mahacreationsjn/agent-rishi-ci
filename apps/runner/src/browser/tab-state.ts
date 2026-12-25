import type { CDPSession, Page } from "playwright-core";

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Most tabs a session's browser holds: a page can open windows in a loop. */
export const MAX_TABS = 50;
/** A page busy in a script or behind a dialog doesn't say its title: don't wait for it. */
const TITLE_TIMEOUT_MS = 2_000;

/** The site a URL is of; its own for one without an origin (`data:`). */
export function siteOf(url: string): string {
  try {
    const { origin } = new URL(url);
    return origin === "null" ? url : origin;
  } catch {
    return url;
  }
}

export interface TabState {
  tabId: string;
  page: Page;
  /** The site its title was read on. */
  site: string;
  cdp?: Promise<CDPSession>;
  /** Settles once the session's viewport is emulated on the tab. */
  sized: Promise<void>;
}

/** A page's title; undefined when it doesn't say it in time. */
export function titleOf(page: Page): Promise<string | undefined> {
  return withTimeout(page.title(), TITLE_TIMEOUT_MS).catch(() => undefined);
}

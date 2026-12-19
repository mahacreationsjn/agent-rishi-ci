/**
 * The CDP methods a relay client may send on a page's session (§17 Phase 2). A view's debugger
 * also answers methods that reach past the page: attaching to the app's other windows, choosing
 * where downloads go, reading what the whole browser does. So only the page's own domains pass,
 * and from the rest just what Playwright sends to every page it attaches to.
 */

const PAGE_DOMAINS = new Set([
  "Accessibility",
  "Animation",
  "CSS",
  "Console",
  "DOM",
  "DOMDebugger",
  "DOMSnapshot",
  "DOMStorage",
  "Debugger",
  "Emulation",
  "Fetch",
  "HeapProfiler",
  // Reads only the streams that this page's own methods opened.
  "IO",
  "IndexedDB",
  "Input",
  "Inspector",
  "Log",
  "Network",
  "Overlay",
  "Page",
  "Performance",
  "PerformanceTimeline",
  "Profiler",
  "Runtime",
  "Security",
  "ServiceWorker",
]);

/** Methods of other domains that stay with the page or tell nothing of other ones. */
const ALSO = new Set([
  "Browser.getVersion",
  "Browser.getWindowForTarget",
  // The page's own frames and workers; the relay routes the sessions this opens.
  "Target.setAutoAttach",
  "Target.detachFromTarget",
]);

/** Methods of the page's domains that reach past it: where the app saves files. */
const REFUSED = new Set(["Page.setDownloadBehavior"]);

export function isPageMethod(method: string, params: Record<string, unknown>): boolean {
  // With no target named, it is about the page itself.
  if (method === "Target.getTargetInfo") return params.targetId === undefined;
  if (REFUSED.has(method)) return false;
  return ALSO.has(method) || PAGE_DOMAINS.has(method.slice(0, method.indexOf(".")));
}

import { type BrowserTab, MAX_FOCUS_TYPE_CHARS } from "@agent-rishi/contracts";
import { z } from "zod";
import { defineTool, ToolError } from "../define";
import { dialogNote, withDialogNote } from "./browser-dialog";

/**
 * Agent browser tools (§12.2): agents drive the same session browser the user watches in the
 * panel. Every call acts on the caller's own session (taken from its MCP token), never on a
 * session named in the input.
 */

export const tabId = z
  .string()
  .min(1)
  .max(100)
  .optional()
  .describe("Tab id (t1, t2, ...); default: the active tab");
export const ref = z
  .string()
  .regex(/^(f\d+)?e\d+$/, "An element ref from browser_snapshot, e.g. e12")
  .describe("Element ref from the latest browser_snapshot, e.g. e12");

function tabLine(tabs: BrowserTab[]): string {
  return tabs
    .map((t) => `${t.active ? "*" : " "} ${t.tabId} ${t.title || "(untitled)"} - ${t.url}`)
    .join("\n");
}

function tabsReport(tabs: BrowserTab[]): string {
  return tabs.length === 0 ? "No tabs are open." : `Tabs:\n${tabLine(tabs)}`;
}

export const browserNavigate = defineTool({
  name: "browser_navigate",
  description:
    "Open a web page in your session's browser (the same browser the user sees in Agent Rishi's browser panel). Opens the browser on first use. Bare host:port gets http://. file:// is refused: serve the folder on localhost instead. Follow with browser_snapshot to read the page.",
  roles: ["agent"],
  scope: "session",
  input: z.object({ url: z.string().min(1).max(8_000), tabId }),
  handler: async (input, { services, sessionId }) => {
    const result = await services.browser.agentNavigate(sessionId, input.url, input.tabId);
    const { tabs } = await services.browser.tabs(sessionId);
    const status = result.status ? ` (HTTP ${result.status})` : "";
    return `Navigated to ${result.url ?? input.url}${status}.\nTabs:\n${tabLine(tabs)}`;
  },
});

export const browserSnapshot = defineTool({
  name: "browser_snapshot",
  description:
    "Accessibility snapshot of the page as YAML, with element refs (e12) to use in browser_click, browser_type, browser_select and browser_upload. Take a new snapshot after the page changes.",
  roles: ["agent"],
  scope: "session",
  input: z.object({ tabId }),
  handler: async (input, { services, sessionId }) => {
    const snap = await services.browser.agentCommand({
      name: "browser.snapshot",
      sessionId,
      tabId: input.tabId,
    });
    const head = `Tab ${snap.tabId}: ${snap.title} - ${snap.url}`;
    // The page is paused under a dialog: there is nothing else to read until it is answered.
    if (snap.dialog) return `${head}\n\n${dialogNote(snap.dialog)}`;
    const note = snap.truncated ? "\n(snapshot truncated)" : "";
    return `${head}\n\n${snap.snapshot}${note}`;
  },
});

export const browserClick = defineTool({
  name: "browser_click",
  description:
    "Click an element by its ref from browser_snapshot. For things without a useful ref (canvas, map, drag handle), click at screenshot coordinates with browser_mouse. To pick an option of a <select> menu (a combobox, or a listbox, in the snapshot) use browser_select, and to upload files (a file input, or a button or drop zone that opens a file chooser) use browser_upload: their popups can't be clicked.",
  roles: ["agent"],
  scope: "session",
  input: z.object({
    ref,
    button: z.enum(["left", "middle", "right"]).optional(),
    doubleClick: z.boolean().optional(),
    tabId,
  }),
  handler: async (input, { services, sessionId }) => {
    const { dialog } = await services.browser.agentCommand({
      name: "browser.click",
      sessionId,
      ...input,
    });
    return withDialogNote(`Clicked ${input.ref}.`, dialog);
  },
});

export const browserType = defineTool({
  name: "browser_type",
  description: `Fill an editable element (input, textarea, contenteditable) by ref, replacing its value (for a <select> menu use browser_select, for a file input browser_upload). Without a ref, types the text as key presses into whatever has focus (at most ${MAX_FOCUS_TYPE_CHARS} characters), e.g. after clicking into a canvas editor with browser_mouse. \`submit: true\` presses Enter afterwards.`,
  roles: ["agent"],
  scope: "session",
  input: z
    .object({
      ref: ref.optional(),
      text: z.string().max(100_000),
      submit: z.boolean().optional(),
      tabId,
    })
    .refine((v) => v.ref !== undefined || v.text.length <= MAX_FOCUS_TYPE_CHARS, {
      message: `Without a ref, type at most ${MAX_FOCUS_TYPE_CHARS} characters`,
      path: ["text"],
    }),
  handler: async (input, { services, sessionId }) => {
    const { dialog } = await services.browser.agentCommand({
      name: "browser.type",
      sessionId,
      ...input,
    });
    const where = input.ref ? `into ${input.ref}` : "at the focused element";
    return withDialogNote(`Typed ${where}${input.submit ? " and pressed Enter" : ""}.`, dialog);
  },
});

export const browserPress = defineTool({
  name: "browser_press",
  description: "Press a key or chord on the focused element, e.g. Enter, Escape, Control+A.",
  roles: ["agent"],
  scope: "session",
  input: z.object({ key: z.string().min(1).max(60), tabId }),
  handler: async (input, { services, sessionId }) => {
    const { dialog } = await services.browser.agentCommand({
      name: "browser.press",
      sessionId,
      ...input,
    });
    return withDialogNote(`Pressed ${input.key}.`, dialog);
  },
});

export const browserLogs = defineTool({
  name: "browser_logs",
  trimOutput: true,
  description:
    "Console messages (including page errors) and network requests captured in your browser. Pass `since` (the last id you saw) to get only new entries.",
  roles: ["agent"],
  scope: "session",
  input: z.object({
    kind: z.enum(["console", "network", "all"]).optional(),
    since: z.int().nonnegative().optional(),
    limit: z.int().min(1).max(500).optional(),
    tabId,
  }),
  handler: async (input, { services, sessionId }) => {
    // Reads captured buffers only: not shown as the agent acting on the page.
    const logs = await services.browser.command({
      name: "browser.logs",
      sessionId,
      ...input,
      limit: input.limit ?? 100,
    });
    const lines: string[] = [];
    if (input.kind !== "network") {
      lines.push(`Console (${logs.console.length}):`);
      for (const e of logs.console) {
        const where = e.url ? ` (${e.url}${e.line !== undefined ? `:${e.line}` : ""})` : "";
        lines.push(`#${e.id} [${e.level}] ${e.text}${where}`);
      }
    }
    if (input.kind !== "console") {
      lines.push(`Network (${logs.network.length}):`);
      for (const e of logs.network) {
        const result = e.failure ?? (e.status === null ? "pending" : String(e.status));
        lines.push(`#${e.id} ${e.method} ${e.url} -> ${result} (${e.resourceType})`);
      }
    }
    return lines.join("\n");
  },
});

export const browserWait = defineTool({
  name: "browser_wait",
  description:
    "Wait until a CSS selector is visible, some text appears, or the network is idle (pass exactly one).",
  roles: ["agent"],
  scope: "session",
  input: z
    .object({
      selector: z.string().min(1).optional(),
      text: z.string().min(1).optional(),
      networkIdle: z.boolean().optional(),
      timeoutMs: z.int().min(1).max(60_000).optional(),
      tabId,
    })
    .refine((v) => [v.selector, v.text, v.networkIdle || undefined].filter(Boolean).length === 1, {
      message: "Pass exactly one of selector, text or networkIdle",
    }),
  handler: async (input, { services, sessionId }) => {
    const { matched } = await services.browser.agentCommand({
      name: "browser.wait",
      sessionId,
      ...input,
    });
    return matched ? "Matched." : "Timed out before it matched.";
  },
});

export const browserEvaluate = defineTool({
  name: "browser_evaluate",
  description:
    "Evaluate a JavaScript expression or function source in the page and return its JSON result. Use it to read page state that the snapshot does not show; prefer browser_click and browser_type for interaction. Runs with a 5 second timeout and a result size cap.",
  roles: ["agent"],
  scope: "session",
  input: z.object({ expression: z.string().min(1).max(20_000), tabId }),
  handler: async (input, { services, sessionId }) => {
    const result = await services.browser.agentCommand({
      name: "browser.evaluate",
      sessionId,
      ...input,
    });
    return result.truncated ? `${result.json}\n(result truncated)` : result.json;
  },
});

export const browserOpenDevServer = defineTool({
  name: "browser_open_dev_server",
  description:
    "Open a local dev server (http://localhost:<port>) in a new tab of your browser. Without a port, Agent Rishi looks for dev servers running in your working directory and opens the only one, or lists them.",
  roles: ["agent"],
  scope: "session",
  input: z.object({
    port: z.int().min(1).max(65535).optional(),
    path: z.string().startsWith("/").max(2_000).optional(),
  }),
  handler: async (input, { services, sessionId }) => {
    let port = input.port;
    if (port === undefined) {
      const servers = await services.browser.sessionDevServers(sessionId);
      if (servers.length === 0) {
        throw new ToolError("No dev server found. Start one, then pass its port.");
      }
      if (servers.length > 1) {
        return `Several dev servers are running; call again with a port:\n${servers
          .map((s) => `- ${s.url}${s.pid ? ` (pid ${s.pid})` : ""}`)
          .join("\n")}`;
      }
      port = servers[0]?.port as number;
    }
    const { tab } = await services.browser.agentOpenDevServer(sessionId, port, input.path);
    return `Opened ${tab.url} in tab ${tab.tabId}. Use browser_snapshot to read it.`;
  },
});

export const browserTabs = defineTool({
  name: "browser_tabs",
  description:
    "Manage tabs in your session's browser (the same browser the user sees). `list` shows the open tabs with their tabId, active marker, title and URL; `open` opens a new tab (opening the browser first when it is not open yet) at `url` when given; `close` closes `tabId` (default: the active tab); `activate` switches the active tab to `tabId` (default: the active tab).",
  roles: ["agent"],
  scope: "session",
  input: z
    .object({
      action: z
        .enum(["list", "open", "close", "activate"])
        .describe("list, open, close or activate"),
      url: z.string().min(1).max(8_000).optional().describe("open: URL to load in the new tab"),
      tabId: tabId.describe("close and activate: tab id (t1, t2, ...); default: the active tab"),
    })
    .superRefine((value, ctx) => {
      if (value.url !== undefined && value.action !== "open") {
        ctx.addIssue({
          code: "custom",
          path: ["url"],
          message: `url is for open, not ${value.action}`,
        });
      }
      if (value.tabId !== undefined && value.action !== "close" && value.action !== "activate") {
        ctx.addIssue({
          code: "custom",
          path: ["tabId"],
          message: `tabId is for close and activate, not ${value.action}`,
        });
      }
    }),
  handler: async (input, { services, sessionId }) =>
    services.browser.agentActivity.track(sessionId, async () => {
      switch (input.action) {
        case "list": {
          const state = await services.browser.tabs(sessionId);
          if (!state.open) {
            return "No browser is open for this session. Use browser_tabs open or browser_navigate to open one.";
          }
          return tabsReport(state.tabs);
        }
        case "open": {
          const state = await services.browser.tabs(sessionId);
          let tab: BrowserTab;
          if (!state.open) {
            const result = await services.browser.open(sessionId, input.url, { native: true });
            const first = result.tabs.find((t) => t.active) ?? result.tabs[0];
            if (!first) throw new ToolError("The browser opened without a tab.");
            tab = first;
          } else {
            const result = await services.browser.agentCommand({
              name: "browser.tabs.open",
              sessionId,
              url: input.url,
            });
            tab = result.tab;
          }
          const after = await services.browser.tabs(sessionId);
          return `Opened tab ${tab.tabId}: ${tab.title || "(untitled)"} - ${tab.url}\n${tabsReport(after.tabs)}`;
        }
        case "close":
        case "activate": {
          const state = await services.browser.tabs(sessionId);
          if (!state.open) {
            throw new ToolError(
              "No browser is open for this session. Use browser_tabs open or browser_navigate to open one.",
            );
          }
          if (state.tabs.length === 0) {
            throw new ToolError("No tabs are open. Use browser_tabs open to open one.");
          }
          const active = state.tabs.find((t) => t.active) ?? state.tabs[0];
          const target = input.tabId ?? active?.tabId;
          if (!target || !state.tabs.some((t) => t.tabId === target)) {
            throw new ToolError(
              `No tab ${input.tabId ?? "(active)"} is open.\n${tabsReport(state.tabs)}`,
            );
          }
          if (input.action === "close") {
            await services.browser.agentCommand({
              name: "browser.tabs.close",
              sessionId,
              tabId: target,
            });
            const after = await services.browser.tabs(sessionId);
            return `Closed tab ${target}.\n${tabsReport(after.tabs)}`;
          }
          await services.browser.agentCommand({
            name: "browser.tabs.activate",
            sessionId,
            tabId: target,
          });
          const after = await services.browser.tabs(sessionId);
          return `Activated tab ${target}.\n${tabsReport(after.tabs)}`;
        }
      }
    }),
});

export const browserHistory = defineTool({
  name: "browser_history",
  description:
    "Go `back`, `forward` or `reload` in your session's browser (the given tab, or the active tab). Returns the resulting URL and the open tabs.",
  roles: ["agent"],
  scope: "session",
  input: z.object({
    action: z.enum(["back", "forward", "reload"]).describe("back, forward or reload"),
    tabId,
  }),
  handler: async (input, { services, sessionId }) => {
    const { url } = await services.browser.agentCommand({
      name: "browser.history",
      sessionId,
      action: input.action,
      tabId: input.tabId,
    });
    const { tabs } = await services.browser.tabs(sessionId);
    return `History ${input.action}: ${url}\n${tabsReport(tabs)}`;
  },
});

import { z } from "zod";
import { BrowserTabId } from "./browser-tab-id";

/** Longest dialog text (message or default prompt text) passed on; the runner cuts the rest. */
export const MAX_DIALOG_TEXT = 10_000;

/** A page dialog nobody answers is dismissed after this long, so a page never waits forever. */
export const DIALOG_TIMEOUT_MS = 120_000;

/**
 * A page's JavaScript dialog: `alert()`, `confirm()`, `prompt()`, or the "Leave site?" of a
 * `beforeunload` handler.
 */
export const BrowserDialogType = z.enum(["alert", "confirm", "prompt", "beforeunload"]);
export type BrowserDialogType = z.infer<typeof BrowserDialogType>;

/**
 * Runner-assigned id of one page dialog (`d` + random hex). An answer names it, so an answer
 * meant for a dialog that already closed can never answer the next one on the same tab.
 */
export const BrowserDialogId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export type BrowserDialogId = z.infer<typeof BrowserDialogId>;

/**
 * A page dialog waiting for an answer (§12.2). The page is paused until a viewer (the panel) or
 * an agent (`browser.dialog`) answers it, or `DIALOG_TIMEOUT_MS` passes and it is dismissed. A
 * tab shows at most one at a time.
 */
export const BrowserDialog = z.object({
  dialogId: BrowserDialogId,
  tabId: BrowserTabId,
  type: BrowserDialogType,
  /** The page that opened it, as it was then: its tab may be shown at another address. */
  url: z.string().max(8_000).optional(),
  /** What the page says or asks (cut to `MAX_DIALOG_TEXT`). */
  message: z.string().max(MAX_DIALOG_TEXT),
  /** `prompt` only: the text its field starts with. */
  defaultValue: z.string().max(MAX_DIALOG_TEXT).optional(),
});
export type BrowserDialog = z.infer<typeof BrowserDialog>;

/**
 * Who closed a page dialog: an `agent` or a `viewer` answered it, nobody did in time
 * (`timeout`), or the `browser` closed it (the tab closed or navigated away, or the dialog was
 * answered in the desktop app's own dialog box).
 */
export const BrowserDialogCloser = z.enum(["agent", "viewer", "timeout", "browser"]);
export type BrowserDialogCloser = z.infer<typeof BrowserDialogCloser>;

/** A page dialog that just closed, and how: `accepted` is OK (Leave), otherwise Cancel. */
export const BrowserDialogClosed = BrowserDialog.extend({
  by: BrowserDialogCloser,
  accepted: z.boolean(),
});
export type BrowserDialogClosed = z.infer<typeof BrowserDialogClosed>;

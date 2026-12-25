import { z } from "zod";
import { Id } from "./common";
import { BrowserCookie, BrowserHandoffTab, BrowserRelayEndpoint } from "./runner/browser";

/**
 * `/ws/browser-host`: the desktop app's main process offers native browser views to the server
 * (§17 Phase 2). Loopback only, with the install token, in both directions of the app's two
 * modes (it started the server, or attached to one `agent-rishi` started). One app per home.
 */

/** Desktop app -> server. */
export const BrowserHostClientMessage = z.discriminatedUnion("type", [
  /** Sent once on connect: this app can host native views. */
  z.object({ type: z.literal("hello"), version: z.string().max(100) }),
  /** Answer to `attach`: the session's relay. */
  z.object({ type: z.literal("attached"), id: z.string().max(100), relay: BrowserRelayEndpoint }),
  /** Answer to `attach` when the app can't host the session (the server falls back). */
  z.object({ type: z.literal("failed"), id: z.string().max(100), message: z.string().max(2_000) }),
  /**
   * The app is quitting: move these sessions to the runner's Chromium (tabs at their URLs, with
   * their cookies). Answered with `handoff.done` once the runner has them, or not at all if the
   * server is gone (the app quits after a timeout).
   */
  z.object({
    type: z.literal("handoff"),
    id: z.string().max(100),
    sessions: z
      .array(
        z.object({
          sessionId: Id,
          tabs: z.array(BrowserHandoffTab).max(50),
          cookies: z.array(BrowserCookie).max(5_000),
        }),
      )
      .max(500),
  }),
]);
export type BrowserHostClientMessage = z.infer<typeof BrowserHostClientMessage>;

/** Server -> desktop app. */
export const BrowserHostServerMessage = z.discriminatedUnion("type", [
  /** Create (or reuse) the session's native browser and answer with its relay. */
  z.object({ type: z.literal("attach"), id: z.string().max(100), sessionId: Id }),
  /** The session's browser was closed, or the session stopped: close its views, forget its logins. */
  z.object({ type: z.literal("detach"), sessionId: Id }),
  /** The hand-off finished; `failed` lists sessions the runner could not take over. */
  z.object({
    type: z.literal("handoff.done"),
    id: z.string().max(100),
    failed: z.array(Id),
  }),
]);
export type BrowserHostServerMessage = z.infer<typeof BrowserHostServerMessage>;

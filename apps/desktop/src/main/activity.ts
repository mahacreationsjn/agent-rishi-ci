import {
  ActivitySummary,
  InboxItemStatus,
  SessionStatus,
  Settings,
  summarizeActivity,
} from "@agent-rishi/contracts";
import { z } from "zod";

export interface ServerStatus {
  connected: boolean;
  activity: ActivitySummary | null;
  settings: Settings | null;
}

export interface ActivityMonitorOptions {
  /** e.g. `http://127.0.0.1:4317`. */
  baseUrl: string;
  token: string;
  /**
   * For a server on this computer: whether it is still the one with this token. Asked before every
   * poll: once it stopped, any program can take its port, and would be sent the token.
   */
  prove?: () => Promise<boolean>;
  intervalMs?: number;
  fetch?: typeof fetch;
  onChange: (status: ServerStatus) => void;
}

/**
 * Polls the server for what the tray, badge, keep-awake and the desktop settings need:
 * `GET /api/activity` (falling back to the snapshot on an older server) and
 * `GET /api/settings`. Small loopback requests every few seconds; `onChange` fires only when
 * something changed.
 */
export class ActivityMonitor {
  private timer: NodeJS.Timeout | undefined;
  private last = "";
  private useSnapshot = false;
  private stopped = false;
  status: ServerStatus = { connected: false, activity: null, settings: null };

  constructor(private readonly opts: ActivityMonitorOptions) {}

  start(): void {
    this.stopped = false;
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.opts.intervalMs ?? 3000);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Poll now (e.g. right after the window changed a setting). */
  async poll(): Promise<ServerStatus> {
    let next: ServerStatus;
    try {
      if (this.opts.prove && !(await this.opts.prove())) throw new Error("not that server");
      if (this.stopped) return this.status;
      const [activity, settings] = await Promise.all([this.activity(), this.get("/api/settings")]);
      next = { connected: true, activity, settings: Settings.parse(settings) };
    } catch {
      next = { ...this.status, connected: false };
    }
    if (this.stopped) return this.status;
    const key = JSON.stringify(next);
    this.status = next;
    if (key !== this.last) {
      this.last = key;
      this.opts.onChange(next);
    }
    return next;
  }

  private async activity(): Promise<ActivitySummary> {
    if (!this.useSnapshot) {
      try {
        return ActivitySummary.parse(await this.get("/api/activity"));
      } catch (error) {
        if (!(error instanceof NotFound)) throw error;
        this.useSnapshot = true; // a server from before /api/activity existed
      }
    }
    // Only the statuses matter, so other servers' extra or older fields don't get in the way.
    const snap = StatusesOnly.parse(await this.get("/api/snapshot", 32 * MB));
    return summarizeActivity(snap.sessions, snap.inbox);
  }

  private async get(path: string, limit = MB): Promise<unknown> {
    const res = await (this.opts.fetch ?? fetch)(`${this.opts.baseUrl}${path}`, {
      headers: { authorization: `Bearer ${this.opts.token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 404) throw new NotFound();
    if (!res.ok) throw new Error(`${path}: ${res.status}`);
    return JSON.parse(await readUpTo(res, limit));
  }
}

const MB = 1024 * 1024;

/** An answer's text; more than `limit` bytes of it, which another computer decides, is an error. */
async function readUpTo(res: Response, limit: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    if (size > limit) throw new Error("The server's answer is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

class NotFound extends Error {}

const StatusesOnly = z.object({
  sessions: z.array(z.object({ status: SessionStatus })),
  inbox: z.array(z.object({ status: InboxItemStatus })),
});

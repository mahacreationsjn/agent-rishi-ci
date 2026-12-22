import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import { readJsonFile, writeJsonFile } from "../json-file";

/** Prefix of a local browser session's token, unlike a remote one's (`cds_`). */
const TOKEN_PREFIX = "cdl_";
const SESSION_MS = 90 * 24 * 60 * 60_000;
/** The desktop app makes a new one each time it opens; the oldest go first. */
const MAX_SESSIONS = 200;

const SessionsFile = z.strictObject({
  sessions: z.array(z.strictObject({ hash: z.string(), expiresAt: z.number() })),
});
type LocalSession = z.infer<typeof SessionsFile>["sessions"][number];

/**
 * This computer's signed-in browsers (§15). The install token in the link is exchanged for a
 * session of the browser's own, so its cookie store never holds the token the CLI, the desktop
 * app and the API use, and one browser can be signed out alone. `<home>/browser-sessions.json`
 * keeps only hashes, keyed with the install token: a new install token ends every session.
 */
export class LocalSessions {
  private sessions: LocalSession[];

  constructor(
    private readonly file: string,
    private readonly installToken: string,
    private readonly port: () => number,
    private readonly now: () => number = Date.now,
  ) {
    // Missing or damaged: every browser opens the link again.
    this.sessions = SessionsFile.safeParse(readJsonFile(file)).data?.sessions ?? [];
  }

  /** Includes the port so side-by-side installs don't clash (cookies ignore ports). */
  cookieName(): string {
    return `agent_rishi_token_${this.port()}`;
  }

  /** Start a session; returns the value of its cookie. */
  create(): string {
    const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const session = { hash: this.hash(token), expiresAt: this.now() + SESSION_MS };
    this.save([...this.live(), session].slice(-MAX_SESSIONS));
    return token;
  }

  verify(token: string | undefined): boolean {
    if (!token?.startsWith(TOKEN_PREFIX)) return false;
    const hash = this.hash(token);
    return this.live().some((s) => s.hash === hash);
  }

  revoke(token: string | undefined): void {
    if (!token || !this.verify(token)) return;
    const hash = this.hash(token);
    this.save(this.live().filter((s) => s.hash !== hash));
  }

  private live(): LocalSession[] {
    const now = this.now();
    return this.sessions.filter((s) => s.expiresAt > now);
  }

  private hash(token: string): string {
    return createHmac("sha256", this.installToken).update(token).digest("hex");
  }

  private save(sessions: LocalSession[]): void {
    this.sessions = sessions;
    writeJsonFile(this.file, { sessions }, 0o600);
  }
}

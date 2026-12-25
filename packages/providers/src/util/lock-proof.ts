import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { request } from "node:http";
import type { RunnerLock } from "@agent-rishi/contracts";

/**
 * Proof that whoever listens on a runner's port is that runner. Its lock file outlives a crash, and
 * then any program, another user's too, can take the port: asking it with the token would hand the
 * token over, and with it the session work that follows. So it is asked for a proof first, which
 * only somebody who can read the lock file can give: an HMAC over a number made up for this question.
 */

/** Where a runner answers with its proof, without a token. */
export const LOCK_PROOF_PATH = "/proof";

export const isProofNonce = (nonce: string) => /^[a-f0-9]{32,128}$/.test(nonce);

export function lockProof(token: string, port: number, nonce: string): string {
  return createHmac("sha256", token).update(`agent-rishi-runner:${port}:${nonce}`).digest("hex");
}

/** The same for the server, whose token is the install token (`GET /api/health?nonce=…`). */
export function serverProof(token: string, port: number, nonce: string): string {
  return createHmac("sha256", token).update(`agent-rishi-server:${port}:${nonce}`).digest("hex");
}

/** What a question to a port on this computer came to. */
type Answer = { kind: "answer"; status: number; body: string } | { kind: "gone" | "silent" };

function ask(
  at: { host?: string; port: number; path: string },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Answer> {
  const timeout = AbortSignal.timeout(timeoutMs);
  return new Promise((resolve) => {
    const req = request(
      {
        host: at.host ?? "127.0.0.1",
        port: at.port,
        path: at.path,
        agent: false,
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (text: string) => {
          body += text;
          if (body.length > 2_000) req.destroy();
        });
        res.on("error", () => resolve({ kind: "silent" }));
        res.on("close", () => resolve({ kind: "answer", status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", (error: NodeJS.ErrnoException) =>
      resolve({ kind: error.code === "ECONNREFUSED" ? "gone" : "silent" }),
    );
    req.end();
  });
}

function same(given: string, expected: string): boolean {
  const [a, b] = [Buffer.from(given), Buffer.from(expected)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Whether the lock's runner answers on its port. Never throws. */
export async function provesLock(
  lock: Pick<RunnerLock, "port" | "token">,
  timeoutMs = 3_000,
  signal?: AbortSignal,
): Promise<boolean> {
  const nonce = randomBytes(32).toString("hex");
  const path = `${LOCK_PROOF_PATH}?nonce=${nonce}`;
  const answer = await ask({ port: lock.port, path }, timeoutMs, signal);
  return (
    answer.kind === "answer" && same(answer.body.trim(), lockProof(lock.token, lock.port, nonce))
  );
}

/**
 * Who answers where an Agent Rishi server should be: that server (`proved`), something that can't
 * show that it has the install token (`unproven`: another program, or a server from before 0.13),
 * nobody (`gone`), or something that takes the connection and doesn't answer (`silent`: busy).
 */
export type ServerAnswer = "proved" | "unproven" | "gone" | "silent";

/**
 * Ask the server at `url`, on this computer, to prove itself before it is sent its token. `port`:
 * the one it listens on itself, when a tunnel's end is asked.
 */
export async function askServer(
  url: string,
  token: string,
  opts: { port?: number; timeoutMs?: number } = {},
): Promise<ServerAnswer> {
  const at = new URL(url);
  const port = Number(at.port || 80);
  const nonce = randomBytes(32).toString("hex");
  const answer = await ask(
    { host: at.hostname.replace(/^\[|\]$/g, ""), port, path: `/api/health?nonce=${nonce}` },
    opts.timeoutMs ?? 3_000,
  );
  if (answer.kind !== "answer") return answer.kind;
  try {
    const { proof } = JSON.parse(answer.body) as { proof?: unknown };
    const expected = serverProof(token, opts.port ?? port, nonce);
    return typeof proof === "string" && same(proof, expected) ? "proved" : "unproven";
  } catch {
    return "unproven";
  }
}

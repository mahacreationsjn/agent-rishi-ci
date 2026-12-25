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

/** Whether the lock's runner answers on its port. Never throws. */
export function provesLock(
  lock: Pick<RunnerLock, "port" | "token">,
  timeoutMs = 3_000,
  signal?: AbortSignal,
): Promise<boolean> {
  const nonce = randomBytes(32).toString("hex");
  const timeout = AbortSignal.timeout(timeoutMs);
  return new Promise((resolve) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: lock.port,
        path: `${LOCK_PROOF_PATH}?nonce=${nonce}`,
        agent: false,
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (text: string) => {
          body += text;
          if (body.length > 1_000) req.destroy();
        });
        res.on("error", () => resolve(false));
        res.on("close", () => {
          const given = Buffer.from(body.trim());
          const expected = Buffer.from(lockProof(lock.token, lock.port, nonce));
          resolve(given.length === expected.length && timingSafeEqual(given, expected));
        });
      },
    );
    req.on("error", () => resolve(false));
    req.end();
  });
}

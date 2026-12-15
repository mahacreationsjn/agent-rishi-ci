import {
  CreateExecutionTargetRequest,
  type ExecutionBackendsResponse,
  type ExecutionTargetResponse,
  type ExecutionTargetsResponse,
  type ExecutionTargetTestResponse,
  ScanSshFingerprintRequest,
  type ScanSshFingerprintResponse,
  UpdateExecutionTargetRequest,
  type WslDiscoveryResponse,
} from "@agent-rishi/contracts";
import { Hono } from "hono";
import { z } from "zod";
import { assertSafeRemoteToken } from "../execution/remote-adapter";
import { computeSshKeyFingerprint } from "../execution/ssh/known-hosts";
import { parseWslListVerbose } from "../execution/wsl/backend";
import type { AppServices } from "../services/container";
import { runTool } from "../services/exec";
import { jsonBody, queryOf } from "./validate";

/**
 * `/api/execution`: where agent sessions can run (`docs/remote-runners.md` §5) and the
 * execution target registry (`/api/execution/targets`, `docs/unified-server-workspace.md`).
 */
export function executionRoutes(s: AppServices) {
  return new Hono()
    .get(
      "/backends",
      queryOf(
        z.object({ projectId: z.string().min(1).optional(), refresh: z.enum(["true"]).optional() }),
      ),
      async (c) => {
        const { projectId, refresh } = c.req.valid("query");
        const project = projectId ? s.projects.get(projectId) : undefined;
        const backends = await s.sandboxes.statuses(project, { refresh: refresh === "true" });
        return c.json<ExecutionBackendsResponse>({ backends });
      },
    )
    .get("/targets", (c) => {
      return c.json<ExecutionTargetsResponse>({ targets: s.executionTargets.list() });
    })
    .get("/targets/:id", (c) => {
      return c.json<ExecutionTargetResponse>({ target: s.executionTargets.get(c.req.param("id")) });
    })
    .post("/targets", jsonBody(CreateExecutionTargetRequest), (c) => {
      const target = s.executionTargets.create(c.req.valid("json"));
      return c.json<ExecutionTargetResponse>({ target }, 201);
    })
    .patch("/targets/:id", jsonBody(UpdateExecutionTargetRequest), (c) => {
      const patch = c.req.valid("json");
      const target = s.executionTargets.update(c.req.param("id"), patch);
      if (patch.wsl || patch.ssh) s.remoteTargets?.targetChanged(target.id);
      return c.json<ExecutionTargetResponse>({ target });
    })
    .delete("/targets/:id", async (c) => {
      s.executionTargets.remove(c.req.param("id"));
      await s.remoteTargets?.targetDeleted(c.req.param("id"));
      return c.json({ ok: true });
    })
    .post("/targets/:id/test", async (c) => {
      return c.json<ExecutionTargetTestResponse>(await s.executionTargets.test(c.req.param("id")));
    })
    .get("/discover/wsl", async (c) => {
      if (process.platform !== "win32") {
        return c.json<WslDiscoveryResponse>({
          supported: false,
          distros: [],
          reason: "WSL discovery is available only on Windows hosts",
        });
      }
      const res = await runTool("wsl.exe", ["--list", "--verbose"], { timeoutMs: 10_000 });
      if (res.code !== 0) {
        return c.json<WslDiscoveryResponse>({
          supported: false,
          distros: [],
          reason: res.stderr.trim() || "wsl.exe --list --verbose failed",
        });
      }
      return c.json<WslDiscoveryResponse>({
        supported: true,
        distros: parseWslListVerbose(res.stdout),
        reason: null,
      });
    })
    .post("/discover/ssh-fingerprint", jsonBody(ScanSshFingerprintRequest), async (c) => {
      const { host, port } = c.req.valid("json");
      let safeHost: string;
      try {
        safeHost = assertSafeRemoteToken(host, "host");
      } catch (err) {
        return c.json<ScanSshFingerprintResponse>(
          {
            ok: false,
            fingerprint: null,
            keyType: null,
            error: err instanceof Error ? err.message : String(err),
          },
          400,
        );
      }

      const res = await runTool("ssh-keyscan", ["-p", String(port), "-T", "10", safeHost], {
        timeoutMs: 12_000,
      });
      if (res.code !== 0) {
        return c.json<ScanSshFingerprintResponse>({
          ok: false,
          fingerprint: null,
          keyType: null,
          error: res.stderr.trim() || `ssh-keyscan failed (exit ${res.code})`,
        });
      }
      const lines = res.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"));
      const chosen = lines.find((l) => l.includes("ssh-ed25519")) ?? lines[0];
      if (!chosen) {
        return c.json<ScanSshFingerprintResponse>({
          ok: false,
          fingerprint: null,
          keyType: null,
          error: `No SSH host key returned by ${safeHost}:${port}`,
        });
      }
      const parts = chosen.split(/\s+/);
      const keyType = parts[1] ?? null;
      const keyBlob = parts[2];
      if (!keyBlob) {
        return c.json<ScanSshFingerprintResponse>({
          ok: false,
          fingerprint: null,
          keyType: null,
          error: "Malformed host key returned by ssh-keyscan",
        });
      }
      return c.json<ScanSshFingerprintResponse>({
        ok: true,
        fingerprint: computeSshKeyFingerprint(keyBlob),
        keyType,
        error: null,
      });
    });
}

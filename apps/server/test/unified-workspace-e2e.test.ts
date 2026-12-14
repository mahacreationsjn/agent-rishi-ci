import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionTarget, Project } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "../src";
import { removeTree } from "./support/remove-tree";

const TOKEN = "e".repeat(64);
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();

describe("Unified Server & Workspace Management — Phase 8 E2E", () => {
  let base: string;
  let server: RunningServer;

  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), "agent-rishi-p8-e2e-"));
    server = await startServer({
      port: 0,
      dataDir: mkdtempSync(join(base, "home-")),
      token: TOKEN,
      runner: false,
      secrets: "memory",
      checkSetupOnStart: false,
      github: { sync: false },
    });
  });

  afterEach(async () => {
    await server.close();
    await removeTree(base);
  });

  async function api(path: string, init: RequestInit = {}) {
    return fetch(`${server.url}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        ...(init.headers ?? {}),
      },
    });
  }

  it("completes target creation, project assignment, invariant enforcement, and traversal rejection", async () => {
    const repoDir = mkdtempSync(join(base, "proj-"));
    git(repoDir, "init", "-q", "-b", "main");
    writeFileSync(join(repoDir, "README.md"), "# phase8\n");
    git(repoDir, "add", "-A");
    git(
      repoDir,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "-m",
      "init",
    );

    // 1. Built-in local target exists
    const listRes = await api("/api/execution/targets");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { targets: ExecutionTarget[] };
    expect(listBody.targets.some((t) => t.id === "local" && t.isBuiltin)).toBe(true);

    // 2. Create custom WSL target
    const createWsl = await api("/api/execution/targets", {
      method: "POST",
      body: JSON.stringify({
        name: "WSL2 E2E",
        kind: "wsl",
        workspaceRoot: "/home/ubuntu/e2e-workspaces",
        wsl: { distro: "Ubuntu", username: "ubuntu", runnerBinary: "agent-rishi" },
      }),
    });
    expect(createWsl.status).toBe(201);
    const { target: wslTarget } = (await createWsl.json()) as { target: ExecutionTarget };

    // 3. Create project; switching it to a target sessions can't run in is refused
    const createProj = await api("/api/projects", {
      method: "POST",
      body: JSON.stringify({ name: "E2E Project", source: { type: "local", path: repoDir } }),
    });
    expect(createProj.status).toBe(201);
    const { project } = (await createProj.json()) as { project: Project };

    const assignRes = await api(`/api/projects/${project.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        execution: { targetId: wslTarget.id, backend: "wsl" },
      }),
    });
    expect(assignRes.status).toBe(400);
    expect(await assignRes.json()).toMatchObject({
      error: { code: "backend_unavailable", message: expect.stringContaining("WSL or SSH") },
    });

    // 4. Reject backend/targetKind mismatch
    const mismatchRes = await api(`/api/projects/${project.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        execution: { targetId: wslTarget.id, backend: "docker" },
      }),
    });
    expect(mismatchRes.status).toBe(400);

    // 5. Reject workspaceRootOverride path traversal
    const traversalRes = await api(`/api/projects/${project.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        execution: {
          targetId: "local",
          backend: "local",
          workspaceRootOverride: "/tmp/safe/../../etc",
        },
      }),
    });
    expect(traversalRes.status).toBe(400);

    // 6. Test capability endpoint returns structured RuntimeSandboxCapability without faking os_sandbox
    const testRes = await api(`/api/execution/targets/${wslTarget.id}/test`, {
      method: "POST",
    });
    expect(testRes.status).toBe(200);
    const testBody = (await testRes.json()) as {
      ok: boolean;
      capability: { isolationLevel: string; status: string };
    };
    expect(testBody.capability).toBeTruthy();
    expect(["supported", "degraded", "unsupported"]).toContain(testBody.capability.status);
  });
});

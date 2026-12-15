import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { findMigrationsDir, openDatabase } from "../src/db/client";
import { executionTargets, projects, vaultItems } from "../src/db/schema";
import { EventStore } from "../src/events/store";
import { SandboxService } from "../src/execution/sandboxes";
import { ensureHome } from "../src/paths";
import { executionRoutes } from "../src/routes/execution";
import { projectRoutes } from "../src/routes/projects";
import { createServices } from "../src/services/container";
import { ServiceError } from "../src/services/errors";
import { MemorySecretStore } from "../src/services/secrets";
import { SettingsStore } from "../src/settings-store";

function withErrorHandler(route: Hono) {
  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof ServiceError) {
      return c.json({ error: err.message, code: err.code }, err.status as 400);
    }
    return c.json({ error: String(err) }, 500);
  });
  app.route("/", route);
  return app;
}

const NOW = "2026-12-12T11:30:00.000Z";
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function setupServerEnv() {
  const home = mkdtempSync(join(tmpdir(), "agent-rishi-exec-targets-"));
  const paths = ensureHome(home);
  const db = openDatabase(join(home, "agent-rishi.db"));
  const store = new EventStore(db.db);
  const settings = new SettingsStore(join(home, "settings.json"));
  const services = createServices({
    db: db.db,
    store,
    settings,
    paths,
    secrets: new MemorySecretStore(),
    // The real service over a Docker that is always there.
    sandboxes: new SandboxService({
      db: db.db,
      hub: {} as never,
      docker: { detect: async () => ({ backend: "docker", available: true }) } as never,
      fake: false,
    }),
    runner: {
      isConnected: () => false,
      request: async () => {
        throw new Error("no runner");
      },
      send: () => {},
      onEvent: () => () => {},
    } as never,
  });
  cleanup.push(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, db, services };
}

describe("Phase 2: ExecutionTarget Registry, Migration & ProjectService", () => {
  it("migrates existing local and docker projects and seeds builtin targets idempotently", () => {
    const home = mkdtempSync(join(tmpdir(), "agent-rishi-mig-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));

    const allMigrations = findMigrationsDir();
    const names = readdirSync(allMigrations).filter((n) => /^\d{14}_/.test(n));
    const preMigrationDir = join(home, "pre-phase2-migrations");
    for (const name of names.filter((n) => n < "20261212112735_cuddly_solo")) {
      mkdirSync(join(preMigrationDir, name), { recursive: true });
      copyFileSync(
        join(allMigrations, name, "migration.sql"),
        join(preMigrationDir, name, "migration.sql"),
      );
    }

    const dbPath = join(home, "upgrade.db");
    // Step 1: Open pre-Phase-2 DB and insert legacy local + docker projects.
    const oldDb = openDatabase(dbPath, preMigrationDir);
    oldDb.client
      .prepare(
        `INSERT INTO projects (id, kind, name, slug, path, is_git_repo, autonomy_mode, vision_path, kill_switch, agent_ci_env, execution_backend, pinned, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, 'assisted', '.agent-rishi/VISION.md', 0, 1, ?, 0, ?, ?, ?)`,
      )
      .run(
        "proj-local",
        "local",
        "Local App",
        "local-app",
        join(home, "local-app"),
        "local",
        0,
        NOW,
        NOW,
      );
    oldDb.client
      .prepare(
        `INSERT INTO projects (id, kind, name, slug, path, is_git_repo, autonomy_mode, vision_path, kill_switch, agent_ci_env, execution_backend, pinned, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, 'assisted', '.agent-rishi/VISION.md', 0, 1, ?, 0, ?, ?, ?)`,
      )
      .run(
        "proj-docker",
        "github",
        "Docker App",
        "docker-app",
        join(home, "docker-app"),
        "docker",
        1,
        NOW,
        NOW,
      );
    oldDb.close();

    // Step 2: Re-open with full migrations (simulating upgrade).
    const upgradedDb = openDatabase(dbPath, allMigrations);
    cleanup.push(() => upgradedDb.close());

    const targetRows = upgradedDb.client
      .prepare("SELECT id, kind, is_builtin FROM execution_targets ORDER BY id")
      .all() as Array<{ id: string; kind: string; is_builtin: number }>;
    expect(targetRows).toEqual([
      { id: "docker", kind: "docker", is_builtin: 1 },
      { id: "local", kind: "local", is_builtin: 1 },
    ]);

    const projectRows = upgradedDb.client
      .prepare("SELECT id, execution_backend, execution_target_id FROM projects ORDER BY id")
      .all() as Array<{ id: string; execution_backend: string; execution_target_id: string }>;
    expect(projectRows).toEqual([
      { id: "proj-docker", execution_backend: "docker", execution_target_id: "docker" },
      { id: "proj-local", execution_backend: "local", execution_target_id: "local" },
    ]);

    // Step 3: Calling ensureBuiltins() repeatedly is idempotent.
    const services = createServices({
      db: upgradedDb.db,
      store: new EventStore(upgradedDb.db),
      settings: new SettingsStore(join(home, "settings.json")),
      paths: ensureHome(home),
      secrets: new MemorySecretStore(),
      runner: {
        isConnected: () => false,
        request: async () => {
          throw new Error("no runner");
        },
        send: () => {},
        onEvent: () => () => {},
      } as never,
    });
    services.executionTargets.ensureBuiltins();
    services.executionTargets.ensureBuiltins();
    expect(
      services.executionTargets
        .list()
        .map((t) => t.id)
        .sort(),
    ).toEqual(["docker", "local"]);
  });

  it("supports /api/execution/targets CRUD, secret redaction, and honest test probing", async () => {
    const { db, services } = setupServerEnv();
    const app = withErrorHandler(executionRoutes(services));

    // Seed a Vault secret and verify it is never exposed in target responses.
    db.db
      .insert(vaultItems)
      .values({
        id: "vault-ssh-1",
        kind: "env-secret",
        name: "ssh-passphrase",
        owner: "owner",
        scope: "global",
        provider: null,
        envName: "SSH_KEY_PASS",
        sealed: "SUPER_SECRET_CIPHERTEXT_DO_NOT_LEAK",
        createdAt: NOW,
        updatedAt: NOW,
        lastUsedAt: null,
      })
      .run();

    const createRes = await app.request("/targets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "WSL Ubuntu",
        kind: "wsl",
        workspaceRoot: "/home/qr-dev/workspaces",
        wsl: { distro: "Ubuntu-24.04" },
        vaultSecretId: "vault-ssh-1",
      }),
    });
    expect(createRes.status).toBe(201);
    const createdText = await createRes.text();
    expect(createdText).not.toContain("SUPER_SECRET_CIPHERTEXT_DO_NOT_LEAK");
    const created = JSON.parse(createdText).target;
    expect(created.kind).toBe("wsl");
    expect(created.vaultSecretId).toBe("vault-ssh-1");

    const listRes = await app.request("/targets");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { targets: Array<{ id: string }> };
    expect(listBody.targets.map((t) => t.id)).toContain(created.id);

    // Phase 2 test probe reports WSL as unsupported until Phase 3 adapter ships.
    const testRes = await app.request(`/targets/${created.id}/test`, { method: "POST" });
    expect(testRes.status).toBe(200);
    const testBody = (await testRes.json()) as {
      ok: boolean;
      capability: { status: string };
    };
    expect(testBody.ok).toBe(false);
    expect(testBody.capability.status).toBe("unsupported");

    // Built-in target cannot be deleted.
    const delBuiltin = await app.request("/targets/local", { method: "DELETE" });
    expect(delBuiltin.status).toBe(400);

    // Custom target with no projects/sessions can be deleted.
    const delCustom = await app.request(`/targets/${created.id}`, { method: "DELETE" });
    expect(delCustom.status).toBe(200);
  });

  it("drops a sandbox an earlier version claimed for this machine", () => {
    const { db, services } = setupServerEnv();
    services.executionTargets.ensureBuiltins();
    db.db
      .update(executionTargets)
      .set({
        isolationLevel: "os_sandbox",
        sandboxCapability: {
          status: "supported",
          isolationLevel: "os_sandbox",
          platform: "linux",
          mechanism: "bubblewrap",
          limitations: [],
          reason: null,
        },
      })
      .where(eq(executionTargets.id, "local"))
      .run();

    const local = services.executionTargets.get("local");
    expect(local.isolationLevel).toBe("app_guard_only");
    // Asks for a new check instead of showing the old one.
    expect(local.sandboxCapability).toBeNull();
  });

  it("enforces targetId invariant, mismatch rejection, legacy compat, and active-session delete guard", async () => {
    const { home, db, services } = setupServerEnv();
    const execApp = withErrorHandler(executionRoutes(services));
    const projApp = withErrorHandler(projectRoutes(services));

    // Create an SSH target.
    const sshTarget = services.executionTargets.create({
      name: "Remote Dev",
      kind: "ssh",
      workspaceRoot: "/srv/workspaces",
      ssh: {
        host: "dev.internal",
        port: 22,
        username: "agent",
        identityFile: null,
        knownHostFingerprint: null,
        runnerBinary: "agent-rishi",
      },
    });

    // Seed a GitHub project directly.
    db.client
      .prepare(
        `INSERT INTO projects (id, kind, name, slug, path, is_git_repo, autonomy_mode, vision_path, kill_switch, agent_ci_env, execution_backend, execution_target_id, pinned, sort_order, github, created_at, updated_at)
         VALUES (?, 'github', 'GH Repo', 'gh-repo', ?, 1, 'assisted', '.agent-rishi/VISION.md', 0, 1, 'local', 'local', 0, 0, ?, ?, ?)`,
      )
      .run(
        "p-gh",
        join(home, "gh-repo"),
        JSON.stringify({
          owner: "org",
          repo: "repo",
          remoteUrl: "https://github.com/org/repo.git",
          defaultBranch: "main",
          private: false,
        }),
        NOW,
        NOW,
      );

    // 1. Legacy API call: { execution: { backend: "docker" } } -> maps to targetId "docker".
    const legacyRes = await projApp.request("/p-gh", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ execution: { backend: "docker" } }),
    });
    expect(legacyRes.status).toBe(200);
    const legacyBody = (await legacyRes.json()) as { execution: unknown };
    expect(legacyBody.execution).toEqual({ backend: "docker", targetId: "docker" });

    // 2. Reject missing/invalid targetId (fail closed).
    const missingRes = await projApp.request("/p-gh", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ execution: { targetId: "non-existent" } }),
    });
    expect(missingRes.status).toBe(400);

    // 3. Reject backend/target-kind mismatch.
    const mismatchRes = await projApp.request("/p-gh", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ execution: { backend: "docker", targetId: sshTarget.id } }),
    });
    expect(mismatchRes.status).toBe(400);

    // 4. These services have no runner hub, so a project can't be switched to an SSH target.
    const assignRes = await projApp.request("/p-gh", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ execution: { targetId: sshTarget.id } }),
    });
    expect(assignRes.status).toBe(400);
    expect(await assignRes.json()).toMatchObject({ code: "backend_unavailable" });
    expect(services.projects.get("p-gh").execution.backend).toBe("docker");

    // Through the service, which checks no machine, the backend is derived from the target.
    const assigned = services.projects.update("p-gh", { execution: { targetId: sshTarget.id } });
    expect(assigned.execution).toEqual({ backend: "ssh", targetId: sshTarget.id });

    // 5. Target referenced by a project cannot be deleted.
    const delUsed = await execApp.request(`/targets/${sshTarget.id}`, { method: "DELETE" });
    expect(delUsed.status).toBe(409);

    // 6. Archive project, add an active session on it -> still cannot delete target.
    db.db.update(projects).set({ archivedAt: NOW }).where(eq(projects.id, "p-gh")).run();
    db.client
      .prepare(
        `INSERT INTO sessions (id, project_id, role, started_by, purpose, work_key, scope, provider, autonomy, status, cwd, created_at, updated_at)
         VALUES ('sess-active-1', 'p-gh', 'engineer', '{"kind":"user"}', 'test', 'w1', '{"kind":"project","id":"p-gh"}', 'fake', 'supervised', 'running', '/srv/workspaces/gh-repo', ?, ?)`,
      )
      .run(NOW, NOW);

    const delActiveSession = await execApp.request(`/targets/${sshTarget.id}`, {
      method: "DELETE",
    });
    expect(delActiveSession.status).toBe(409);
  });
});

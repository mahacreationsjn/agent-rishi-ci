import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxRef } from "@agent-rishi/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type RunningServer, startServer } from "../src";
import { DockerBackend } from "../src/execution/docker/backend";
import { sampleSession } from "./helpers";
import { waitUntil } from "./support/harness";
import { storedReply } from "./support/link-turn";
import { removeTree } from "./support/remove-tree";

/**
 * The runner image, built and run by a real Docker (`docs/remote-runners.md` §5.2). It downloads
 * the base image and packages, so it runs only when asked to, after `pnpm build`:
 * `AGENT_RISHI_REAL_DOCKER=1` (the Package workflow, started by hand, does).
 */
describe.runIf(process.env.AGENT_RISHI_REAL_DOCKER === "1")("the real runner image", () => {
  let home: string;
  let backend: DockerBackend;
  let image: string;
  let ref: SandboxRef;
  let server: RunningServer | undefined;
  const recordId = `real-${randomBytes(4).toString("hex")}`;
  const inside = (...args: string[]) =>
    execFileSync("docker", ["exec", ref.container, ...args], { encoding: "utf8" }).trim();

  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd });

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "agent-rishi-real-docker-"));
    backend = new DockerBackend({
      home,
      gitIdentity: async () => ({ name: "Test User", email: "test@example.com" }),
    });
    expect(await backend.detect()).toMatchObject({ available: true });
    ({ image } = await backend.prepare());
    ref = await backend.provision({
      recordId,
      sessionId: "s-real",
      projectId: "p-real",
      image,
      cpus: 1,
      memoryMb: 1024,
      fake: true,
    });
  }, 900_000);

  afterAll(async () => {
    await server?.close();
    if (ref) await backend.remove(ref);
    if (home) await removeTree(home);
  }, 120_000);

  it("isn't built again while the bundle is the same", async () => {
    const built: string[] = [];
    expect(await backend.prepare((line) => built.push(line))).toEqual({ image });
    expect(built).toEqual([]);
  });

  it("runs as an ordinary user without rights, and holds no secret", () => {
    expect(inside("id", "-u")).toBe("1000");
    expect(inside("sh", "-c", "grep CapEff /proc/self/status")).toMatch(/0{16}$/);
    // Its own disk is read-only; git's settings and the tools' caches need somewhere to go.
    expect(inside("sh", "-c", "touch /opt/x 2>&1 || true")).toContain("Read-only");
    expect(inside("git", "config", "--global", "user.email")).toBe("test@example.com");
    expect(inside("sh", "-c", "touch ~/.cached && npm config get cache")).toBe("/data/home/.npm");
    const history = execFileSync("docker", ["history", "--no-trunc", image], { encoding: "utf8" });
    expect(`${inside("env")}\n${history}`).not.toMatch(/token|secret|password/i);
  });

  it("runs an agent's turn for the server over the link", async () => {
    // The project's origin, at the same path in the container, which can't see this computer.
    const work = join(home, "work");
    const bare = join(home, "origin.git");
    git(home, "init", "-q", "-b", "main", work);
    writeFileSync(join(work, "README.md"), "# real\n");
    git(work, "add", "-A");
    git(work, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-m", "x");
    git(home, "clone", "-q", "--bare", work, bare);
    git(work, "remote", "add", "origin", bare);
    const packed = execFileSync("tar", ["-c", "-C", home, "origin.git"]);
    inside("mkdir", "-p", home);
    const unpack = ["exec", "-i", ref.container, "tar", "-x", "--no-same-owner", "-C", home];
    execFileSync("docker", unpack, { input: packed });

    const nobody = async () => undefined;
    server = await startServer({
      port: 0,
      dataDir: join(home, "server"),
      token: "f".repeat(64),
      runner: false,
      secrets: "memory",
      checkSetupOnStart: false,
      userHome: home,
      github: { sync: false },
      gitBroker: {
        cloneUrl: async () => bare,
        credentialFor: nobody,
        credentialForProject: nobody,
      },
    });
    const running = server;
    const client = running.runners.add({
      id: recordId,
      backend: "docker",
      launch: null,
      link: backend.openLink(ref),
    } as Parameters<typeof running.runners.add>[0]);
    await client.start();
    await waitUntil(() => client.status.state === "connected", 60_000);

    const { project } = await running.services.projects.create({
      source: { type: "local", path: work },
    });
    const { sessionRepo, sessions } = running.services;
    const pending = {
      input: { text: "hello from the container", attachments: [] },
      workspace: { mode: "worktree" as const },
    };
    sessionRepo.create(
      {
        ...sampleSession,
        id: "s-real",
        projectId: project.id,
        scope: { projectId: project.id },
        status: "queued",
        runnerId: client.status.runnerId,
      },
      {
        workspaceMode: "worktree",
        workspaceFallback: null,
        forced: null,
        queuedBehind: [],
        pending,
      },
    );
    sessions.startQueued(sessionRepo.get("s-real"));
    await sessions.launching.get("s-real");
    const { cwd, branch } = sessionRepo.get("s-real");
    expect(cwd).toMatch(/^\/data\//);
    await waitUntil(() => sessionRepo.get("s-real").status === "idle", 60_000);
    expect(storedReply(running, "s-real").completed).toContain("hello from the container");
    expect(inside("git", "-C", cwd, "branch", "--show-current")).toBe(branch);
    expect(inside("cat", `${cwd}/README.md`)).toBe("# real");
  }, 180_000);

  it("keeps its files when it is stopped, and leaves nothing once removed", async () => {
    inside("sh", "-c", "echo kept > /data/kept");
    await backend.stop(ref);
    expect(await backend.state(ref)).toBe("exited");
    await backend.start(ref);
    await waitUntil(async () => (await backend.state(ref)) === "running", 30_000);
    expect(inside("cat", "/data/kept")).toBe("kept");
    expect(await backend.diskUsageMb(ref)).toBeLessThan(200);
    await server?.close();
    server = undefined;
    await backend.remove(ref);
    expect(await backend.state(ref)).toBeNull();
    const volumes = execFileSync("docker", ["volume", "ls", "-q"], { encoding: "utf8" });
    expect(volumes).not.toContain(ref.volume);
  }, 120_000);
});

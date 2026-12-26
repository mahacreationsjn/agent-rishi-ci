import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboxItem } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { runners } from "../src/db/schema-runners";
import { SandboxDiskWatch } from "../src/execution/disk-watch";
import { ExecutionTargetService } from "../src/services/execution/target-service";
import { removeTree } from "./support/remove-tree";
import { ScriptedBackend } from "./support/scripted-backend";

/** A container that writes without end is stopped at the disk limit (`docs/remote-runners.md` §5.2). */

const NOW = "2026-12-22T00:00:00.000Z";
const record = (id: string, over: Partial<typeof runners.$inferInsert> = {}) => ({
  id,
  runnerId: `runner-${id}`,
  backend: "docker" as const,
  isHome: false,
  state: "connected" as const,
  sandboxRef: `agent-rishi-${id}`,
  sessionId: `session-${id}`,
  projectId: "p1",
  imageVersion: null,
  createdAt: NOW,
  ...over,
});

let dir: string;
let database: Database;
let targets: ExecutionTargetService;
let backend: ScriptedBackend;
let raised: InboxItem[];
let logs: string[];
let watch: SandboxDiskWatch;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-disk-"));
  database = openDatabase(join(dir, "db.sqlite"));
  targets = new ExecutionTargetService({ db: database.db, home: dir } as never);
  targets.ensureBuiltins();
  backend = new ScriptedBackend(dir);
  raised = [];
  logs = [];
  watch = new SandboxDiskWatch({
    db: database.db,
    backend,
    raise: (item) => raised.push(item),
    log: (line) => logs.push(line),
  });
  database.db
    .insert(runners)
    .values(record("a") as never)
    .run();
});

afterEach(async () => {
  watch.stop();
  database.close();
  await removeTree(dir);
});

const setLimit = (diskGb: number) =>
  targets.update("docker", { docker: { image: null, cpus: 2, memoryMb: 4096, diskGb } });

describe("the disk limit of a container", () => {
  it("stops one over the limit, says so, and starts it again once the limit is raised", async () => {
    await watch.check();
    expect(backend.calls).not.toContain("stop");

    backend.diskMb = 20 * 1024 + 1;
    await watch.check();
    expect(backend.sandboxState).toBe("exited");
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ sessionId: "session-a", notify: "needs_you" });
    expect(raised[0]?.body).toMatch(/20 GB/);

    // It stays stopped, and is told of once.
    await watch.check();
    expect(backend.sandboxState).toBe("exited");
    expect(raised).toHaveLength(1);

    setLimit(40);
    await watch.check();
    expect(backend.sandboxState).toBe("running");
    await watch.check();
    expect(backend.sandboxState).toBe("running");
  });

  it("leaves a container someone else stopped, and one that is deleted", async () => {
    backend.diskMb = 999_999;
    backend.sandboxState = "exited";
    await watch.check();
    database.db.update(runners).set({ state: "deleted" }).run();
    backend.sandboxState = "running";
    await watch.check();
    expect(backend.calls).not.toContain("stop");
    expect(backend.calls).not.toContain("start");
  });

  it("stops one that can't be measured again and again, until the limit is raised", async () => {
    const measure = backend.diskUsageMb;
    backend.diskUsageMb = async () => {
      throw new Error("Docker timed out");
    };
    await watch.check();
    await watch.check();
    expect(backend.sandboxState).toBe("running");
    await watch.check();
    expect(backend.sandboxState).toBe("exited");
    expect(raised).toHaveLength(1);
    expect(raised[0]?.body).toMatch(/couldn't measure/);
    await watch.check();
    expect(raised).toHaveLength(1);
    backend.diskUsageMb = measure;
    setLimit(40);
    await watch.check();
    expect(backend.sandboxState).toBe("running");
  });

  it("goes on when one can't be measured", async () => {
    backend.diskUsageMb = async () => {
      throw new Error("Docker timed out");
    };
    await watch.check();
    expect(logs.join()).toMatch(/Docker timed out/);
    expect(backend.sandboxState).toBe("running");
  });
});

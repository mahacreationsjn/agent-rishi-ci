import { randomBytes } from "node:crypto";
import type {
  ExecutionTarget,
  Project,
  RunnerRecord,
  Session,
  WorktreeCleanupOutcome,
} from "@agent-rishi/contracts";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { sessions } from "../db/schema";
import { findRunnerByRunnerId } from "../events/runner-projection";
import type { RunnerClient } from "../runner/client";
import { errorMessage, ServiceError } from "../services/errors";
import type { Exec } from "../services/exec";
import { findExecutionTarget } from "../services/execution/target-rows";
import { projectCloneUrl } from "../services/git-broker";
import { BackendError } from "./backend";
import { checkClone, deletedMessage, type HeldClone, keptOutcome } from "./clone-check";
import { type RemoteTargetAdapter, remoteRunnerHome } from "./remote-adapter";
import { parseRemoteRef, remoteRecords, remoteRef, sessionsOn } from "./remote-records";
import type { SandboxHub } from "./sandboxes";
import { waitFor } from "./wait";

export interface RemoteTargetsDeps {
  db: Db;
  hub: SandboxHub;
  adapters: Record<"wsl" | "ssh", RemoteTargetAdapter>;
  /** Runs git, to read the URL a target would clone a project from. */
  exec: Exec;
  /** Load the Fake provider in the targets' runners (when the server has it on). */
  fake: boolean;
  /** How long a runner on a target may take to start and answer (default 2 minutes). */
  connectTimeoutMs?: number;
  log?: (message: string) => void;
}

const NO_ORIGIN =
  "Sessions in a WSL or SSH target clone the project there, and this project has no origin remote to clone from";

const CLONE: HeldClone = { in: "The clone on the target", kept: "it was kept", with: "the clone" };

/** How long a runner of an older version may take to finish its turns before it is replaced. */
const DRAIN_TIMEOUT_MS = 60_000;
const REMOVE_TIMEOUT_MS = 2 * 60_000;

const anotherRunner = (target: ExecutionTarget) =>
  `${target.name} has another runner than this project's sessions ran on: their folder there was deleted, or the target is another machine now`;

/** What a link depends on in a target. */
const settingsOf = (t: ExecutionTarget) => JSON.stringify([t.kind, t.workspaceRoot, t.wsl, t.ssh]);

/** The runner that answered isn't the one its record is about (`journalIdRefusal`). */
class OtherRunnerError extends BackendError {}

/**
 * Sessions in WSL and SSH targets (`docs/remote-runners.md` §8). Each project gets one runner per
 * target, in a folder of its own under the workspace root, shared by its sessions: each has its
 * own clone there. The runner is started by its link (`runner-link --start`), so one that is gone
 * after the target restarted comes back with the next connection, and it is stopped once no
 * session needs it. Agents use the target's own CLIs and sign-ins.
 */
export class RemoteTargets {
  private closed = false;
  /** The target's settings each runner was linked with, by its record. */
  private readonly linkedWith = new Map<string, string>();
  /** One change at a time to each runner (by `sandboxRef`). */
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Sessions placed on a runner that may not carry its id yet, so it isn't stopped under them. */
  private readonly placing = new Map<string, Set<string>>();

  constructor(private readonly deps: RemoteTargetsDeps) {}

  /** Refuse switching `project` to a target it can't use, with the reason (PATCH). */
  async assertUsable(project: Project, targetId: string): Promise<void> {
    const target = this.target(targetId);
    const refuse = (why: string) => new ServiceError(400, "backend_unavailable", why);
    if (!(await projectCloneUrl(this.deps.exec, project))) throw refuse(NO_ORIGIN);
    const found = await this.adapter(target).detect(target);
    if (found.available) return;
    throw refuse(
      [found.reason, found.fix].filter(Boolean).join(" ") || `${target.name} isn't ready`,
    );
  }

  /** Connect the session's project to its runner on the target; returns its journal id. */
  async place(session: Session, project: Project): Promise<string> {
    const target = this.target(project.execution.targetId ?? "");
    const runnerHome = remoteRunnerHome(target, project);
    const ref = remoteRef(target.id, runnerHome);
    return this.exclusive(ref, async () => {
      this.assertSame(target);
      const placing = this.placing.get(ref) ?? new Set();
      this.placing.set(ref, placing.add(session.id));
      try {
        const { client, recordId } = await this.linked(target, runnerHome, project.id);
        if (client.status.providers.some((p) => p.id === session.provider)) {
          return client.status.runnerId as string;
        }
        await this.stopIfIdle(recordId, ref, session.id);
        throw new ServiceError(
          400,
          "provider_not_on_target",
          `${session.provider} isn't available in ${target.name}`,
        );
      } catch (error) {
        placing.delete(session.id);
        throw error;
      }
    });
  }

  /** Link again to a runner that was stopped, or never linked since the server started. */
  async revive(record: RunnerRecord): Promise<void> {
    if (!record.sandboxRef || (record.backend !== "wsl" && record.backend !== "ssh")) return;
    const { targetId, runnerHome } = parseRemoteRef(record.sandboxRef);
    await this.exclusive(record.sandboxRef, () =>
      this.linked(this.target(targetId), runnerHome, record.projectId),
    );
  }

  /** After a server restart: link again to every runner a session still needs, in the background. */
  reattach(): void {
    for (const record of remoteRecords(this.deps.db)) {
      if (sessionsOn(this.deps.db, record.runnerId) > 0) void this.keepTrying(record);
    }
  }

  /** The target was edited: runners linked through its old settings are linked again. */
  targetChanged(targetId: string): void {
    for (const record of remoteRecords(this.deps.db, targetId)) {
      if (!this.deps.hub.client(record.id)) continue;
      // Not waited for: a link that is being made now may take its time to give up.
      void this.exclusive(record.sandboxRef, () => this.deps.hub.remove(record.id)).then(() =>
        this.keepTrying(record),
      );
    }
  }

  /** The target was deleted, which is refused while a session needs it: forget its runners. */
  async targetDeleted(targetId: string): Promise<void> {
    for (const record of remoteRecords(this.deps.db, targetId)) {
      await this.deps.hub.remove(record.id, { deleted: true });
    }
  }

  close(): void {
    this.closed = true;
  }

  /**
   * Remove an archived session's clone from its target, under the same rule as a container's
   * (`SandboxService.release`): work that exists only there keeps it unless `force`. Without a
   * connection nothing can be deleted, forced or not. The runner stops with its last session.
   */
  async release(
    session: Session,
    record: RunnerRecord,
    opts: { force: boolean },
  ): Promise<WorktreeCleanupOutcome> {
    if (session.worktreeRemovedAt) return { status: "none", message: null };
    const ref = record.sandboxRef as string;
    const { targetId, runnerHome } = parseRemoteRef(ref);
    return this.exclusive(ref, async (): Promise<WorktreeCleanupOutcome> => {
      let client: RunnerClient;
      try {
        const target = this.target(targetId);
        const linked = await this.linked(target, runnerHome, record.projectId);
        if (linked.recordId !== record.id) {
          await this.stopIfIdle(linked.recordId, ref, session.id);
          return { status: "none", message: anotherRunner(target) };
        }
        client = linked.client;
      } catch (error) {
        if (error instanceof ServiceError && error.code === "target_runner_changed") {
          return { status: "none", message: error.message };
        }
        const message = `${errorMessage(error)}. The session's clone there was kept; archive it again to retry.`;
        return { status: "failed", message };
      }
      const check = await checkClone({
        runner: this.deps.hub.forRunnerId(session.runnerId as string),
        cwd: session.cwd,
      });
      const kept = opts.force ? null : keptOutcome(check, CLONE);
      if (kept) {
        await this.stopIfIdle(record.id, ref);
        return kept;
      }
      const sessionId = session.id;
      try {
        await client.request({ name: "session.stop", sessionId }).catch(() => undefined);
        await client.request({ name: "workspace.removeClone", sessionId }, REMOVE_TIMEOUT_MS);
      } catch (error) {
        return { status: "failed", message: errorMessage(error) };
      }
      this.placing.get(ref)?.delete(sessionId);
      await this.stopIfIdle(record.id, ref, sessionId);
      return {
        status: "removed",
        message: deletedMessage(check, CLONE),
        ...(check.kind === "work" ? { unpushed: check.work } : {}),
      };
    });
  }

  private target(id: string): ExecutionTarget & { kind: "wsl" | "ssh" } {
    const target = findExecutionTarget(this.deps.db, id);
    if (target?.kind === "wsl" || target?.kind === "ssh") return { ...target, kind: target.kind };
    throw new ServiceError(409, "target_not_found", "The project's execution target was deleted");
  }

  /** Refuse to go on with a target the user has changed since it was read. */
  private assertSame(target: ExecutionTarget): void {
    if (settingsOf(this.target(target.id)) === settingsOf(target)) return;
    const why = `${target.name} was changed while it was being connected. Try again`;
    throw new BackendError(why);
  }

  private adapter(target: { kind: "wsl" | "ssh" }): RemoteTargetAdapter {
    return this.deps.adapters[target.kind];
  }

  private exclusive<T>(ref: string, run: () => Promise<T>): Promise<T> {
    const result = (this.locks.get(ref) ?? Promise.resolve()).then(run);
    this.locks.set(
      ref,
      result.catch(() => undefined),
    );
    return result;
  }

  private get timeoutMs(): number {
    return this.deps.connectTimeoutMs ?? 120_000;
  }

  /**
   * The connected client of the runner in `runnerHome`: the one there is, else linked now, after
   * checking the target. A runner whose folder was deleted comes back as another one: its record
   * is deleted and a new one made, unless sessions still count on what was there.
   */
  private async linked(
    target: ExecutionTarget & { kind: "wsl" | "ssh" },
    runnerHome: string,
    projectId: string | null,
  ): Promise<{ client: RunnerClient; recordId: string }> {
    const { hub, db } = this.deps;
    const sandboxRef = remoteRef(target.id, runnerHome);
    const record = remoteRecords(db, target.id).find((r) => r.sandboxRef === sandboxRef);
    let existing = record && hub.client(record.id);
    if (record && existing && this.linkedWith.get(record.id) !== settingsOf(target)) {
      // Linked with settings the target no longer has.
      await hub.remove(record.id);
      existing = undefined;
    }
    try {
      if (record && existing) {
        // A target that is off says so at once, instead of after the time a start may take.
        if (existing.status.state !== "connected") await this.adapter(target).prepare(target);
        await this.connected(existing, target);
        return { client: existing, recordId: record.id };
      }
      return await this.link(target, sandboxRef, record, projectId);
    } catch (error) {
      if (!record || !(error instanceof OtherRunnerError)) throw error;
      if (sessionsOn(db, record.runnerId) > 0) {
        throw new ServiceError(
          409,
          "target_runner_changed",
          `${anotherRunner(target)}. Archive those sessions, or point the target back`,
        );
      }
      await hub.remove(record.id, { deleted: true });
      // The target points at a machine it was on before: that runner keeps its own record.
      const journalId = /journal id (\S+)/.exec(error.message)?.[1] ?? "";
      const known = findRunnerByRunnerId(db, journalId);
      const before = known?.sandboxRef === sandboxRef ? known : undefined;
      return await this.link(target, sandboxRef, before, projectId);
    }
  }

  private async link(
    target: ExecutionTarget & { kind: "wsl" | "ssh" },
    sandboxRef: string,
    record: RunnerRecord | undefined,
    projectId: string | null,
  ): Promise<{ client: RunnerClient; recordId: string }> {
    const { hub, fake } = this.deps;
    const { runnerHome } = parseRemoteRef(sandboxRef);
    const adapter = this.adapter(target);
    const { version } = await adapter.prepare(target);
    this.assertSame(target); // Checking a host takes seconds, and the user may edit it meanwhile.
    const recordId = record?.id ?? `${target.kind}-${randomBytes(5).toString("hex")}`;
    this.linkedWith.set(recordId, settingsOf(target));
    const client = hub.add({
      id: recordId,
      backend: target.kind,
      link: adapter.openLink(target, runnerHome, { fake }),
      // Reached only through the link: there is no lock file on this machine to find.
      dir: runnerHome,
      lockFile: `${runnerHome}/runner/runner.json`,
      launch: null,
      sandboxRef,
      projectId,
      sessionId: null,
    });
    try {
      client.start().catch(() => undefined); // `connected` reports why
      await this.connected(client, target);
      await this.replaceOutdated(client, version);
    } catch (error) {
      await hub.remove(recordId, { deleted: !record }).catch(() => undefined);
      throw error;
    }
    // The MCP proxy is configured right after the handshake; the session's tools need it.
    await waitFor(() => client.mcpProxyUrl !== null, 15_000);
    return { client, recordId };
  }

  /** Wait until the client is connected; fail at once when the runner is another one. */
  private async connected(client: RunnerClient, target: ExecutionTarget): Promise<void> {
    const refused = () => client.status.lastError?.includes("was refused: journal id") === true;
    const isConnected = () => client.status.state === "connected";
    const incompatible = () => client.status.state === "incompatible";
    await waitFor(() => isConnected() || refused() || incompatible(), this.timeoutMs);
    if (isConnected()) return;
    const why = client.status.lastError ?? "it did not answer in time";
    if (refused()) throw new OtherRunnerError(why);
    throw new BackendError(`Could not connect to the runner in ${target.name}: ${why}`);
  }

  /**
   * The CLI on the target was upgraded while its runner kept running: let the runner finish, and
   * the link, which the client opens again, start the new version. Only once per link, so a CLI
   * that is merely older than the server (and compatible) isn't restarted over and over.
   * Whatever version the runner that comes back reports, it is the one to use: the target's
   * lock is held here, and with it every message that has to link first.
   */
  private async replaceOutdated(client: RunnerClient, installed: string): Promise<void> {
    if (client.status.version === installed) return;
    const before = client.instanceId;
    this.deps.log?.(`targets: replacing runner ${client.status.version} with ${installed}`);
    await client
      .request({
        name: "runner.drain",
        reason: `upgrade to ${installed}`,
        exitWhenDrained: true,
        timeoutMs: DRAIN_TIMEOUT_MS,
      })
      .catch(() => undefined);
    const replaced = () => client.status.version === installed || client.instanceId !== before;
    await waitFor(
      () => client.status.state === "connected" && replaced(),
      DRAIN_TIMEOUT_MS + this.timeoutMs,
    );
  }

  private async keepTrying(record: RunnerRecord): Promise<void> {
    const needed = () => !this.closed && sessionsOn(this.deps.db, record.runnerId) > 0;
    for (let wait = 5_000; needed(); wait = Math.min(wait * 2, 60_000)) {
      try {
        return await this.revive(record);
      } catch (error) {
        if (this.closed) return;
        this.deps.log?.(`targets: ${record.id}: ${errorMessage(error)}`);
        // Another runner, or no target: only the user can change that.
        if (error instanceof ServiceError) return;
      }
      await new Promise((resolve) => setTimeout(resolve, wait).unref());
    }
  }

  /** Stop the runner when no session but `except` needs it; its folder and record stay. */
  private async stopIfIdle(recordId: string, ref: string, except?: string): Promise<void> {
    const { hub, db } = this.deps;
    const client = hub.client(recordId);
    if (!client || sessionsOn(db, client.status.runnerId, except) > 0) return;
    for (const id of this.placing.get(ref) ?? []) {
      const row = db
        .select({ runnerId: sessions.runnerId })
        .from(sessions)
        .where(eq(sessions.id, id))
        .get();
      if (id !== except && row && !row.runnerId) return;
    }
    this.placing.delete(ref);
    await client.request({ name: "runner.shutdown" }).catch(() => undefined);
    await hub.remove(recordId);
  }
}

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  CreateServerConnectionRequest,
  type ServerConnection,
  ServerConnectionRegistry,
  type ServerConnectionStatus,
  UpdateServerConnectionRequest,
} from "@agent-rishi/contracts";
import { askServer } from "@agent-rishi/providers/lock-proof";
import { INSECURE_URL, isSecureServerUrl } from "./server-bridge";
import { type CredentialStore, SafeStorageCredentialStore } from "./server-credentials";

/** `port`: the one a server on this computer listens on itself, at the other end of a tunnel. */
export type HealthCheckFn = (
  url: string,
  token: string | null,
  port?: number,
) => Promise<{ ok: boolean; status: ServerConnectionStatus; error: string | null }>;

/** Whether an address is on this computer, where any user's program can answer: http is only here. */
export const isOnThisComputer = (url: string) => new URL(url).protocol === "http:";

async function defaultHealthCheck(
  url: string,
  token: string | null,
  port?: number,
): Promise<{ ok: boolean; status: ServerConnectionStatus; error: string | null }> {
  if (token && isOnThisComputer(url)) {
    // It shows that it knows the credential before it is sent.
    const answer = await askServer(url, token, { port, timeoutMs: 4000 });
    if (answer === "gone" || answer === "silent")
      return { ok: false, status: "unreachable", error: "No Agent Rishi server answers there" };
    if (answer === "unproven") {
      const error =
        "The server there can't prove that it knows the saved credential, so it wasn't sent. The credential is wrong, or that Agent Rishi is older than this one: update it";
      return { ok: false, status: "auth_failed", error };
    }
  }
  try {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(new URL("/api/health", url), {
      headers,
      signal: AbortSignal.timeout(4000),
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, status: "auth_failed", error: `Authentication failed (${res.status})` };
    }
    if (!res.ok) {
      return { ok: false, status: "unreachable", error: `Server returned HTTP ${res.status}` };
    }
    return { ok: true, status: "connected", error: null };
  } catch (err) {
    return {
      ok: false,
      status: "unreachable",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface ServerRegistryOptions {
  homeDir: string;
  localUrl?: string;
  credentials?: CredentialStore;
  checkHealth?: HealthCheckFn;
}

/**
 * Client-side registry of Agent Rishi Server connections (`~/.agent-rishi/desktop/servers.json`).
 * Strictly separate from server-side `ExecutionTarget` persistence.
 */
export class ServerConnectionRegistryStore {
  private readonly registryPath: string;
  private readonly credentials: CredentialStore;
  private readonly checkHealth: HealthCheckFn;
  private localUrl: string;
  private registry: ServerConnectionRegistry;

  constructor(opts: ServerRegistryOptions) {
    const desktopDir = join(opts.homeDir, "desktop");
    this.registryPath = join(desktopDir, "servers.json");
    this.credentials =
      opts.credentials ?? new SafeStorageCredentialStore(join(desktopDir, "credentials.enc"));
    this.checkHealth = opts.checkHealth ?? defaultHealthCheck;
    this.localUrl = opts.localUrl ?? "http://127.0.0.1:4317";
    this.registry = this.load();
  }

  private load(): ServerConnectionRegistry {
    let parsed: ServerConnectionRegistry = {
      version: 1,
      activeConnectionId: null,
      connections: [],
    };
    if (existsSync(this.registryPath)) {
      try {
        const raw = JSON.parse(readFileSync(this.registryPath, "utf8"));
        parsed = ServerConnectionRegistry.parse(raw);
      } catch {
        // fall back to fresh default registry if corrupted
      }
    }

    const now = new Date().toISOString();
    const hasLocal = parsed.connections.some((c) => c.id === "local");
    if (!hasLocal) {
      parsed = {
        ...parsed,
        connections: [
          {
            id: "local",
            name: "Local Server",
            kind: "local",
            isDefault: true,
            url: this.localUrl,
            ssh: null,
            wsl: null,
            keychainRef: null,
            hasCredential: false,
            terminalShell: "auto",
            status: "unknown",
            lastCheckedAt: null,
            lastError: null,
            createdAt: now,
            updatedAt: now,
          },
          ...parsed.connections,
        ],
      };
    }

    if (
      !parsed.activeConnectionId ||
      !parsed.connections.some((c) => c.id === parsed.activeConnectionId)
    ) {
      parsed = { ...parsed, activeConnectionId: "local" };
    }

    try {
      this.save(parsed);
    } catch {
      // Best-effort during initial seed (e.g. non-writable test home like "/unused").
      this.registry = parsed;
    }
    return parsed;
  }

  private save(next: ServerConnectionRegistry): void {
    mkdirSync(dirname(this.registryPath), { recursive: true });
    const tmp = `${this.registryPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(tmp, this.registryPath);
    this.registry = next;
  }

  setLocalUrl(url: string): void {
    this.localUrl = url;
    const updated = this.registry.connections.map((c) =>
      c.id === "local" ? { ...c, url, updatedAt: new Date().toISOString() } : c,
    );
    this.registry = { ...this.registry, connections: updated };
    try {
      this.save(this.registry);
    } catch {
      // Best-effort when updating dynamic local port.
    }
  }

  list(): ServerConnectionRegistry {
    return structuredClone(this.registry);
  }

  get(id: string): ServerConnection | undefined {
    return this.registry.connections.find((c) => c.id === id);
  }

  getCredential(id: string): string | null {
    const conn = this.get(id);
    if (!conn?.keychainRef) return null;
    return this.credentials.get(conn.keychainRef);
  }

  add(input: CreateServerConnectionRequest): ServerConnection {
    const parsed = CreateServerConnectionRequest.parse(input);
    if (parsed.url && !isSecureServerUrl(parsed.url)) throw new Error(INSECURE_URL);
    const id = randomUUID();
    const now = new Date().toISOString();
    let keychainRef: string | null = null;
    let hasCredential = false;
    if (parsed.credential) {
      keychainRef = `server:${id}`;
      this.credentials.set(keychainRef, parsed.credential);
      hasCredential = true;
    }

    const conn: ServerConnection = {
      id,
      name: parsed.name,
      kind: parsed.kind,
      isDefault: false,
      url: parsed.kind === "local" || parsed.kind === "http" ? (parsed.url ?? null) : null,
      ssh: parsed.kind === "ssh" ? (parsed.ssh ?? null) : null,
      wsl: parsed.kind === "wsl" ? (parsed.wsl ?? null) : null,
      keychainRef,
      hasCredential,
      terminalShell: parsed.terminalShell ?? "auto",
      status: "unknown",
      lastCheckedAt: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    this.save({
      ...this.registry,
      connections: [...this.registry.connections, conn],
    });
    return structuredClone(conn);
  }

  update(id: string, patch: UpdateServerConnectionRequest): ServerConnection {
    const parsed = UpdateServerConnectionRequest.parse(patch);
    const existing = this.get(id);
    if (!existing) throw new Error(`Server connection "${id}" not found`);
    if (parsed.url && !isSecureServerUrl(parsed.url)) throw new Error(INSECURE_URL);

    let keychainRef = existing.keychainRef;
    let hasCredential = existing.hasCredential;
    // The credential was given for the server at the old address: it never goes to another one.
    const moved = (["url", "ssh", "wsl"] as const).some(
      (key) => parsed[key] !== undefined && !isDeepStrictEqual(parsed[key], existing[key]),
    );
    if (parsed.credential === null || (moved && parsed.credential === undefined)) {
      if (keychainRef) this.credentials.delete(keychainRef);
      keychainRef = null;
      hasCredential = false;
    } else if (typeof parsed.credential === "string") {
      keychainRef = keychainRef ?? `server:${id}`;
      this.credentials.set(keychainRef, parsed.credential);
      hasCredential = true;
    }

    const updated: ServerConnection = {
      ...existing,
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.url !== undefined ? { url: parsed.url } : {}),
      ...(parsed.ssh !== undefined ? { ssh: parsed.ssh } : {}),
      ...(parsed.wsl !== undefined ? { wsl: parsed.wsl } : {}),
      ...(parsed.terminalShell !== undefined ? { terminalShell: parsed.terminalShell } : {}),
      keychainRef,
      hasCredential,
      updatedAt: new Date().toISOString(),
    };

    this.save({
      ...this.registry,
      connections: this.registry.connections.map((c) => (c.id === id ? updated : c)),
    });
    return structuredClone(updated);
  }

  remove(id: string): { ok: boolean } {
    const existing = this.get(id);
    if (!existing) throw new Error(`Server connection "${id}" not found`);
    if (existing.isDefault || existing.id === "local") {
      throw new Error("The default local server connection cannot be deleted");
    }
    if (existing.keychainRef) {
      this.credentials.delete(existing.keychainRef);
    }
    const nextConnections = this.registry.connections.filter((c) => c.id !== id);
    const nextActive =
      this.registry.activeConnectionId === id ? "local" : this.registry.activeConnectionId;
    this.save({
      ...this.registry,
      activeConnectionId: nextActive,
      connections: nextConnections,
    });
    return { ok: true };
  }

  async test(
    id: string,
    tunnelUrl?: string,
  ): Promise<{ ok: boolean; status: ServerConnectionStatus; error: string | null }> {
    const existing = this.get(id);
    if (!existing) throw new Error(`Server connection "${id}" not found`);

    let result: { ok: boolean; status: ServerConnectionStatus; error: string | null };
    if (existing.kind === "local" || existing.kind === "http") {
      if (!existing.url) {
        result = { ok: false, status: "unreachable", error: "Missing server URL" };
      } else if (!isSecureServerUrl(existing.url)) {
        result = { ok: false, status: "unreachable", error: INSECURE_URL };
      } else {
        result = await this.checkHealth(existing.url, this.getCredential(id));
      }
    } else if (existing.kind === "wsl") {
      const port = existing.wsl?.remotePort ?? 4317;
      result = await this.checkHealth(`http://127.0.0.1:${port}`, this.getCredential(id));
    } else if (tunnelUrl) {
      const port = existing.ssh?.remotePort;
      result = await this.checkHealth(tunnelUrl, this.getCredential(id), port);
    } else {
      result = {
        ok: false,
        status: "unreachable",
        error: "SSH tunnel must be started before probing remote HTTP health",
      };
    }

    // Edited or removed while it was asked: this is about the address it had then.
    const current = this.get(id);
    if (!current) return result;
    const now = new Date().toISOString();
    const updated: ServerConnection = {
      ...current,
      status: result.status,
      lastCheckedAt: now,
      lastError: result.error,
      updatedAt: now,
    };
    this.save({
      ...this.registry,
      connections: this.registry.connections.map((c) => (c.id === id ? updated : c)),
    });
    return result;
  }

  markDisconnected(id: string, reason: string): void {
    const existing = this.get(id);
    if (!existing) return;
    const now = new Date().toISOString();
    const updated: ServerConnection = {
      ...existing,
      status: "unreachable",
      lastCheckedAt: now,
      lastError: reason,
      updatedAt: now,
    };
    this.save({
      ...this.registry,
      connections: this.registry.connections.map((c) => (c.id === id ? updated : c)),
    });
  }

  setActive(id: string): ServerConnection {
    const existing = this.get(id);
    if (!existing) throw new Error(`Server connection "${id}" not found`);
    this.save({
      ...this.registry,
      activeConnectionId: id,
    });
    return structuredClone(existing);
  }
}

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { safeStorage } from "electron";

export interface CredentialStore {
  set(ref: string, secret: string): void;
  get(ref: string): string | null;
  delete(ref: string): void;
}

/**
 * OS-keychain-backed credential store using Electron's `safeStorage`.
 * Raw secrets are never written to `servers.json` and never returned over IPC.
 */
export class SafeStorageCredentialStore implements CredentialStore {
  private readonly memoryFallback = new Map<string, string>();

  constructor(private readonly filePath: string) {}

  private readMap(): Record<string, string> {
    if (!existsSync(this.filePath)) return {};
    try {
      return JSON.parse(readFileSync(this.filePath, "utf8")) as Record<string, string>;
    } catch {
      return {};
    }
  }

  private writeMap(map: Record<string, string>): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(map), { mode: 0o600 });
    renameSync(tmp, this.filePath);
    if (process.platform !== "win32") {
      try {
        chmodSync(this.filePath, 0o600);
      } catch {
        // best-effort on filesystems without POSIX modes
      }
    }
  }

  set(ref: string, secret: string): void {
    if (!safeStorage.isEncryptionAvailable()) {
      this.memoryFallback.set(ref, secret);
      return;
    }
    const encrypted = safeStorage.encryptString(secret).toString("base64");
    const map = this.readMap();
    map[ref] = encrypted;
    this.writeMap(map);
  }

  get(ref: string): string | null {
    if (this.memoryFallback.has(ref)) {
      return this.memoryFallback.get(ref) ?? null;
    }
    if (!safeStorage.isEncryptionAvailable()) return null;
    const map = this.readMap();
    const raw = map[ref];
    if (!raw) return null;
    try {
      return safeStorage.decryptString(Buffer.from(raw, "base64"));
    } catch {
      return null;
    }
  }

  delete(ref: string): void {
    this.memoryFallback.delete(ref);
    const map = this.readMap();
    if (ref in map) {
      delete map[ref];
      this.writeMap(map);
    }
  }
}

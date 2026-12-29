import type { SecretKey } from "@agent-rishi/contracts";

/**
 * Keychain entries only Agent Rishi itself uses. They are not `SecretKey`s, so `/api/secrets`
 * never lists, sets or deletes them. `vault.dataKey`: the key that seals Vault items.
 */
export type InternalSecretKey = "vault.dataKey";

/** Every name the keychain store accepts. */
export type StoredSecretKey = SecretKey | InternalSecretKey;

/**
 * Secrets in the OS keychain (§6), e.g. an optional ElevenLabs key. Values never go to files,
 * logs or API responses.
 */
export interface SecretStore {
  readonly backend: "keyring" | "memory";
  /** False when what it holds is gone once the computer restarts (Linux's kernel keyring). */
  readonly lasting?: boolean;
  get(key: StoredSecretKey): Promise<string | null>;
  set(key: StoredSecretKey, value: string): Promise<void>;
  delete(key: StoredSecretKey): Promise<void>;
}

/** In-memory store for tests and machines without a usable keychain. */
export class MemorySecretStore implements SecretStore {
  readonly backend = "memory" as const;
  private readonly values = new Map<StoredSecretKey, string>();

  async get(key: StoredSecretKey): Promise<string | null> {
    return this.values.get(key) ?? null;
  }
  async set(key: StoredSecretKey, value: string): Promise<void> {
    this.values.set(key, value);
  }
  async delete(key: StoredSecretKey): Promise<void> {
    this.values.delete(key);
  }
}

interface KeyringEntry {
  getPassword(): Promise<string | null>;
  setPassword(password: string): Promise<void>;
  deletePassword(): Promise<boolean>;
}
/** On Linux: the Secret Service (GNOME Keyring, KWallet), or the kernel's keyring in memory. */
type LinuxStore = "secret-service" | "keyutils";
type EntryCtor = new (
  service: string,
  account: string,
  options?: { linux?: { store?: LinuxStore } } | null,
) => KeyringEntry;

/** OS keychain through `@napi-rs/keyring` (Credential Manager, Keychain, Secret Service). */
export class KeyringSecretStore implements SecretStore {
  readonly backend = "keyring" as const;

  constructor(
    private readonly Entry: EntryCtor,
    private readonly service = "agent-rishi",
  ) {}

  async get(key: StoredSecretKey): Promise<string | null> {
    return new this.Entry(this.service, key).getPassword();
  }
  async set(key: StoredSecretKey, value: string): Promise<void> {
    await new this.Entry(this.service, key).setPassword(value);
  }
  async delete(key: StoredSecretKey): Promise<void> {
    await new this.Entry(this.service, key).deletePassword();
  }
}

/**
 * Linux's keychain. By itself the library takes the kernel's keyring when there is no Secret
 * Service, without saying so, and that one is empty after a restart. Here the store is always
 * named, and `lasting` says which it is. An entry found only in the kernel's keyring, where
 * versions before this one may have put it, moves to the Secret Service when it is read.
 */
class LinuxSecretStore implements SecretStore {
  readonly backend = "keyring" as const;
  readonly lasting: boolean;

  constructor(
    private readonly Entry: EntryCtor,
    private readonly service = "agent-rishi",
  ) {
    this.lasting = this.hasSecretService();
  }

  /** The library throws at once for a store that isn't there. */
  private hasSecretService(): boolean {
    try {
      return Boolean(new this.Entry(this.service, "probe", { linux: { store: "secret-service" } }));
    } catch {
      return false;
    }
  }

  private entry(key: StoredSecretKey, store: LinuxStore): KeyringEntry {
    return new this.Entry(this.service, key, { linux: { store } });
  }
  private main(key: StoredSecretKey): KeyringEntry {
    return this.entry(key, this.lasting ? "secret-service" : "keyutils");
  }

  async get(key: StoredSecretKey): Promise<string | null> {
    const value = await this.main(key).getPassword();
    if (value !== null || !this.lasting) return value;
    const kernel = this.entry(key, "keyutils");
    const old = await kernel.getPassword().catch(() => null);
    if (old === null) return null;
    await this.main(key).setPassword(old);
    if ((await this.main(key).getPassword()) === old) await kernel.deletePassword().catch(() => {});
    return old;
  }
  async set(key: StoredSecretKey, value: string): Promise<void> {
    await this.main(key).setPassword(value);
  }
  async delete(key: StoredSecretKey): Promise<void> {
    await this.main(key).deletePassword();
    if (this.lasting)
      await this.entry(key, "keyutils")
        .deletePassword()
        .catch(() => {});
  }
}

/**
 * The OS keychain when the native module loads, else an in-memory store (secrets then last
 * only until the server stops). Loaded lazily so a missing prebuilt binary never blocks startup.
 */
export async function createSecretStore(
  log?: (m: string) => void,
  platform: NodeJS.Platform = process.platform,
  load: () => Promise<unknown> = () => import("@napi-rs/keyring"),
): Promise<SecretStore> {
  try {
    const mod = (await load()) as { AsyncEntry: EntryCtor };
    if (platform !== "linux") return new KeyringSecretStore(mod.AsyncEntry);
    const store = new LinuxSecretStore(mod.AsyncEntry);
    if (!store.lasting) {
      log?.("no Secret Service keyring: secrets are kept only until this computer restarts");
    }
    return store;
  } catch (error) {
    log?.(`keychain unavailable, keeping secrets in memory: ${String(error)}`);
    return new MemorySecretStore();
  }
}

import { randomBytes } from "node:crypto";
import {
  type CreateVaultGrantRequest,
  CreateVaultGrantRequest as CreateVaultGrantSchema,
  type CreateVaultItemRequest,
  GithubCommentDestination,
  GithubIssuesDestination,
  type ImportVaultEnvResponse,
  isGithubCommentCredential,
  isGithubIssuesCredential,
  type LocalOwner,
  StreamTails,
  type UpdateVaultItemRequest,
  type VaultAuditAction,
  type VaultAuditEntry,
  type VaultAuditQuery,
  type VaultGrant,
  type VaultItem,
  type VaultState,
  type VaultStatus,
} from "@agent-rishi/contracts";
import { and, count, desc, eq, lt, type SQL } from "drizzle-orm";
import type { Db } from "../../db/client";
import { vaultAudit, vaultGrants, vaultItems, vaultMeta } from "../../db/schema";
import type { Tx } from "../../events/projection-db";
import type { EventRedactor } from "../../events/store";
import { badRequest, conflict, forbidden, notFound, ServiceError } from "../errors";
import type { SecretStore } from "../secrets";
import {
  decodeDataKey,
  encodeDataKey,
  newDataKey,
  open,
  type SealContext,
  seal,
  VaultSealError,
} from "./crypto";
import { parseEnvText } from "./env-import";
import { erasing } from "./erase";
import { allows, describeBounds, describeUse, toGrant } from "./grants";
import { HiddenValues } from "./hidden-values";
import { NOT_KEPT } from "./reasons";
import { redactEvent, redactText } from "./redaction";

/** Where and by whom a value is to be applied, matched against grants (§3.3). */
export interface VaultUse {
  role: string | null;
  projectId: string | null;
  destination: string | null;
  sessionId?: string | null;
  /**
   * Only this grant may allow the use; another that would (a broader one, say) doesn't count.
   * For a caller that holds a grant of its own, such as a connection's.
   */
  grantId?: string;
}

export interface VaultServiceDeps {
  db: Db;
  /** The OS keychain, which holds only the data key. */
  keys: SecretStore;
  owner: LocalOwner;
  /**
   * Keep the data key in an in-memory store (tests). Without it, a store that isn't the OS
   * keychain leaves the Vault unavailable, since its key would be lost when the server stops.
   */
  allowMemoryKey?: boolean;
  now?: () => Date;
  log?: (message: string) => void;
}

const KEY_CHECK = "key-check";
const KEY_CHECK_TEXT = "agent-rishi vault key check";

type ItemRow = typeof vaultItems.$inferSelect;
type GrantRow = typeof vaultGrants.$inferSelect;

const newId = (prefix: "vlt" | "vgr") => `${prefix}_${randomBytes(16).toString("hex")}`;

/**
 * The Vault (`docs/foundation.md` §3): items sealed with a data key kept in the OS keychain,
 * the owner's grants, and an audit of every use and change. No method returns a value except
 * `use`, which Agent Rishi calls to apply one, never a tool an agent can reach.
 *
 * It fails closed. A missing or wrong key locks it: nothing is read, made or overwritten, and
 * the key is never re-created while there are items it sealed. Items can still be deleted.
 */
export class VaultService {
  private key: Buffer | null = null;
  private state: VaultState = "unavailable";
  private reason: string | null = "The Vault has not been opened yet.";
  /** Values of the readable items by id, and the ones still to hide. */
  private readonly values = new HiddenValues();

  constructor(private readonly deps: VaultServiceDeps) {}

  private get db(): Db {
    return this.deps.db;
  }

  private now(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  /** Read the key and the items. Called on start, and again after deletes while locked. */
  async open(): Promise<VaultStatus> {
    this.key = null;
    this.values.clear();
    const items = this.itemCount();
    const { keys } = this.deps;
    const kept = this.deps.allowMemoryKey || (keys.backend !== "memory" && keys.lasting !== false);
    if (!kept && (items === 0 || keys.backend === "memory")) {
      return this.settle(
        "unavailable",
        "There is no OS keychain to keep the Vault's key in, so the Vault can't keep anything. On Linux, install and unlock a Secret Service keyring (GNOME Keyring or KWallet), then restart Agent Rishi.",
      );
    }
    let stored: string | null;
    try {
      stored = await keys.get("vault.dataKey");
    } catch (error) {
      const why = `The OS keychain could not be read (${String(error)}).`;
      return items > 0 ? this.settle("locked", why) : this.settle("unavailable", why);
    }
    let key = stored === null ? null : decodeDataKey(stored);
    if (stored !== null && !key) {
      return this.settle(
        items > 0 ? "locked" : "unavailable",
        "The Vault's key in the OS keychain is damaged. Agent Rishi doesn't overwrite it; remove the keychain entry agent-rishi / vault.dataKey and restart to start a new, empty Vault.",
      );
    }
    const check = this.db.select().from(vaultMeta).where(eq(vaultMeta.key, KEY_CHECK)).get();
    if (items === 0) {
      if (!key) {
        const made = newDataKey();
        try {
          await keys.set("vault.dataKey", encodeDataKey(made));
          if ((await keys.get("vault.dataKey")) !== encodeDataKey(made)) {
            return this.settle("unavailable", "The OS keychain didn't keep the Vault's key.");
          }
        } catch (error) {
          return this.settle(
            "unavailable",
            `The Vault's key could not be saved in the OS keychain (${String(error)}).`,
          );
        }
        key = made;
      }
      // An empty Vault takes the keychain's key, whatever sealed the check before.
      if (!check || !this.opens(key, check.value)) {
        const value = seal(key, KEY_CHECK_TEXT, this.checkContext());
        this.db
          .insert(vaultMeta)
          .values({ key: KEY_CHECK, value })
          .onConflictDoUpdate({ target: vaultMeta.key, set: { value } })
          .run();
      }
      this.key = key;
      return this.settle("ready", null);
    }
    const plural = items === 1 ? "item" : "items";
    if (!key) {
      return this.settle(
        "locked",
        `The Vault's key is missing from the OS keychain, so its ${items} ${plural} can't be read. Bring the keychain entry back, or delete the items to start again.`,
      );
    }
    if (!check || !this.opens(key, check.value)) {
      return this.settle(
        "locked",
        `The key in the OS keychain doesn't match the Vault's ${items} ${plural} (were they restored from another computer?). Nothing was changed; delete the items to start again.`,
      );
    }
    this.key = key;
    for (const row of this.db.select().from(vaultItems).all()) {
      try {
        this.values.set(row.id, open(key, row.sealed, itemContext(row)));
      } catch (error) {
        if (!(error instanceof VaultSealError)) throw error;
        this.deps.log?.(`vault: item ${row.id} can't be decrypted`);
      }
    }
    return this.settle("ready", kept ? null : NOT_KEPT);
  }

  status(): VaultStatus {
    return { state: this.state, reason: this.reason, items: this.itemCount() };
  }

  list(): VaultItem[] {
    return this.db
      .select()
      .from(vaultItems)
      .orderBy(vaultItems.createdAt)
      .all()
      .map((row) => this.toItem(row));
  }

  get(id: string): VaultItem {
    return this.toItem(this.row(id));
  }

  create(request: CreateVaultItemRequest): VaultItem {
    const [item] = this.createAll([request], "item.created");
    if (!item) throw new Error("unreachable: one request makes one item");
    return item;
  }

  /**
   * Save each `NAME=value` of a `.env` file as an `env-secret` item named after its variable,
   * all at once. Lines left out, and variables the Vault already has, come back with why.
   */
  importEnv(text: string): ImportVaultEnvResponse {
    this.sealingKey();
    const { entries, skipped } = parseEnvText(text);
    const existing = new Set(
      this.db
        .select({ envName: vaultItems.envName })
        .from(vaultItems)
        .where(eq(vaultItems.kind, "env-secret"))
        .all()
        .map((r) => r.envName),
    );
    const fresh = entries.filter((e) => {
      if (!existing.has(e.name)) return true;
      skipped.push({ line: e.line, name: e.name, reason: "Already in the Vault" });
      return false;
    });
    const created = this.createAll(
      fresh.map((e) => ({ kind: "env-secret", name: e.name, envName: e.name, value: e.value })),
      "item.imported",
    );
    return { created, skipped: skipped.sort((a, b) => a.line - b.line) };
  }

  /** Seal and store items in one transaction, each audited with `action`. */
  private createAll(
    requests: CreateVaultItemRequest[],
    action: "item.created" | "item.imported",
  ): VaultItem[] {
    const key = this.sealingKey();
    const at = this.now();
    const made = requests.map((request) => {
      const row: ItemRow = {
        id: newId("vlt"),
        kind: request.kind,
        name: request.name,
        owner: this.deps.owner.id,
        scope: "personal",
        provider: request.kind === "api-credential" ? request.provider : null,
        envName: request.kind === "env-secret" ? request.envName : null,
        sealed: "",
        createdAt: at,
        updatedAt: at,
        lastUsedAt: null,
      };
      row.sealed = seal(key, request.value, itemContext(row));
      return { row, value: request.value };
    });
    if (made.length === 0) return [];
    this.db.transaction((tx) => {
      for (const { row } of made) {
        tx.insert(vaultItems).values(row).run();
        this.record(tx, action, row, {});
      }
    });
    for (const { row, value } of made) this.values.set(row.id, value);
    return made.map(({ row }) => this.toItem(row));
  }

  update(id: string, request: UpdateVaultItemRequest): VaultItem {
    const row = this.row(id);
    const key = request.value === undefined ? null : this.sealingKey();
    const at = this.now();
    const next: ItemRow = { ...row, name: request.name ?? row.name, updatedAt: at };
    if (key && request.value !== undefined)
      next.sealed = seal(key, request.value, itemContext(row));
    const save = () =>
      this.db.transaction((tx) => {
        tx.update(vaultItems)
          .set({ name: next.name, sealed: next.sealed, updatedAt: at })
          .where(eq(vaultItems.id, id))
          .run();
        if (next.name !== row.name) {
          this.record(tx, "item.renamed", next, { detail: `was "${row.name}"` });
        }
        if (request.value !== undefined) this.record(tx, "item.value_changed", next, {});
      });
    if (request.value === undefined) save();
    else {
      erasing(this.db, save);
      this.values.set(id, request.value);
    }
    return this.toItem(next);
  }

  /** Delete an item and its grants. Works while locked; an emptied locked Vault opens again. */
  async delete(id: string): Promise<void> {
    const row = this.row(id);
    erasing(this.db, () =>
      this.db.transaction((tx) => {
        tx.delete(vaultGrants).where(eq(vaultGrants.itemId, id)).run();
        tx.delete(vaultItems).where(eq(vaultItems.id, id)).run();
        this.record(tx, "item.deleted", row, {});
      }),
    );
    this.values.delete(id);
    if (this.state !== "ready" && this.itemCount() === 0) await this.open();
  }

  listGrants(itemId?: string): VaultGrant[] {
    return this.db
      .select()
      .from(vaultGrants)
      .where(itemId ? eq(vaultGrants.itemId, itemId) : undefined)
      .orderBy(vaultGrants.createdAt)
      .all()
      .map(toGrant);
  }

  /** Active grants with exact bounds, for integrations that never accept wildcard consent. */
  exactGrants(scope: { role: string; projectId: string; destination: string }): VaultGrant[] {
    const at = this.now();
    return this.db
      .select()
      .from(vaultGrants)
      .where(
        and(
          eq(vaultGrants.owner, this.deps.owner.id),
          eq(vaultGrants.role, scope.role),
          eq(vaultGrants.projectId, scope.projectId),
          eq(vaultGrants.destination, scope.destination),
        ),
      )
      .orderBy(desc(vaultGrants.createdAt), desc(vaultGrants.id))
      .all()
      .filter((grant) => grant.expiresAt === null || grant.expiresAt > at)
      .map(toGrant);
  }

  grant(input: CreateVaultGrantRequest): VaultGrant {
    const request = CreateVaultGrantSchema.parse(input);
    const item = this.row(request.itemId);
    const readCredential = isGithubIssuesCredential(item);
    const writeCredential = isGithubCommentCredential(item);
    if (
      readCredential !== GithubIssuesDestination.safeParse(request.destination).success ||
      writeCredential !== GithubCommentDestination.safeParse(request.destination).success ||
      (readCredential && (!request.role || !request.projectId)) ||
      (writeCredential && (request.role !== "pm" || !request.projectId))
    ) {
      throw badRequest(
        "A GitHub issues integration token needs its matching destination, project and eligible role.",
        "invalid_integration_grant",
      );
    }
    const at = this.now();
    if (request.expiresAt !== null && request.expiresAt <= at) {
      throw badRequest("A grant must end in the future", "grant_expired");
    }
    const row: GrantRow = {
      id: newId("vgr"),
      itemId: item.id,
      role: request.role,
      projectId: request.projectId,
      destination: request.destination,
      expiresAt: request.expiresAt,
      owner: this.deps.owner.id,
      scope: "personal",
      createdAt: at,
    };
    this.db.transaction((tx) => {
      tx.insert(vaultGrants).values(row).run();
      this.record(tx, "grant.created", item, { grantId: row.id, detail: describeBounds(row) });
    });
    return toGrant(row);
  }

  revoke(grantId: string): void {
    const grant = this.db.select().from(vaultGrants).where(eq(vaultGrants.id, grantId)).get();
    if (!grant) throw notFound("No such grant", "grant_not_found");
    const item = this.row(grant.itemId);
    this.db.transaction((tx) => {
      tx.delete(vaultGrants).where(eq(vaultGrants.id, grantId)).run();
      this.record(tx, "grant.revoked", item, { grantId, detail: describeBounds(grant) });
    });
  }

  audit(query: VaultAuditQuery): VaultAuditEntry[] {
    const where: SQL[] = [];
    if (query.itemId) where.push(eq(vaultAudit.itemId, query.itemId));
    if (query.before) where.push(lt(vaultAudit.seq, query.before));
    return this.db
      .select()
      .from(vaultAudit)
      .where(where.length > 0 ? and(...where) : undefined)
      .orderBy(desc(vaultAudit.seq))
      .limit(query.limit)
      .all() as VaultAuditEntry[];
  }

  /**
   * An item's value, for Agent Rishi to apply where `use` says, when a grant allows it. Without
   * one it is refused (`vault_grant_needed`) and the refusal is recorded. Both are audited.
   */
  use(itemId: string, use: VaultUse): string {
    const row = this.row(itemId);
    this.readyKey();
    const value = this.values.get(itemId);
    if (value === undefined) {
      throw conflict(
        `"${row.name}" can't be decrypted. Enter its value again.`,
        "vault_unreadable",
      );
    }
    const at = this.now();
    const grant = this.db
      .select()
      .from(vaultGrants)
      .where(eq(vaultGrants.itemId, itemId))
      .all()
      .find((g) => (use.grantId === undefined || g.id === use.grantId) && allows(g, use, at));
    const detail = describeUse(use);
    const sessionId = use.sessionId ?? null;
    if (!grant) {
      this.db.transaction((tx) => this.record(tx, "item.use_refused", row, { sessionId, detail }));
      throw forbidden(`"${row.name}" isn't granted for ${detail}.`, "vault_grant_needed");
    }
    this.db.transaction((tx) => {
      tx.update(vaultItems).set({ lastUsedAt: at }).where(eq(vaultItems.id, itemId)).run();
      this.record(tx, "item.used", row, { grantId: grant.id, sessionId, detail });
    });
    return value;
  }

  /** Record that a granted item was kept from `use`, and why. */
  refuse(itemId: string, use: VaultUse, detail: string): void {
    const sessionId = use.sessionId ?? null;
    const row = this.row(itemId);
    this.db.transaction((tx) => this.record(tx, "item.use_refused", row, { sessionId, detail }));
  }

  /** The items a session was given in its environment (a use without a destination), ever. */
  usedBy(sessionId: string): string[] {
    const uses = this.db
      .selectDistinct({ id: vaultAudit.itemId, detail: vaultAudit.detail })
      .from(vaultAudit)
      .where(and(eq(vaultAudit.sessionId, sessionId), eq(vaultAudit.action, "item.used")))
      .all();
    return uses.flatMap((u) => (u.detail?.endsWith("destination none") ? [u.id] : []));
  }

  /** Every readable value, longest first: for redaction outside the event log (exports). */
  knownValues(): readonly string[] {
    return this.values.all;
  }

  /** `text` for the server's log file, where an error can quote what it was about. */
  readonly hide = (text: string): string => redactText(text, this.values.all);

  /** Hides every known value in an event before the event log stores it. */
  redactor(): EventRedactor {
    const tails = new StreamTails();
    return (event) => redactEvent(event, this.values.all, tails);
  }

  private settle(state: VaultState, reason: string | null): VaultStatus {
    this.state = state;
    this.reason = reason;
    if (reason) this.deps.log?.(`vault ${state}: ${reason}`);
    return this.status();
  }

  private readyKey(): Buffer {
    if (this.state === "ready" && this.key) return this.key;
    const reason = this.reason ?? "The Vault isn't ready.";
    if (this.state === "locked") throw conflict(reason, "vault_locked");
    throw new ServiceError(503, "vault_unavailable", reason);
  }

  /** The key for a new value: refused while the key itself wouldn't survive a restart. */
  private sealingKey(): Buffer {
    const key = this.readyKey();
    if (this.reason) throw conflict(this.reason, "vault_key_not_kept");
    return key;
  }

  private opens(key: Buffer, sealed: string): boolean {
    try {
      return open(key, sealed, this.checkContext()) === KEY_CHECK_TEXT;
    } catch {
      return false;
    }
  }

  private checkContext(): SealContext {
    return { id: KEY_CHECK, owner: this.deps.owner.id, purpose: KEY_CHECK };
  }

  private itemCount(): number {
    return this.db.select({ n: count() }).from(vaultItems).get()?.n ?? 0;
  }

  private row(id: string): ItemRow {
    const row = this.db.select().from(vaultItems).where(eq(vaultItems.id, id)).get();
    if (!row) throw notFound("No such Vault item", "vault_item_not_found");
    return row;
  }

  private toItem(row: ItemRow): VaultItem {
    const base = {
      id: row.id,
      name: row.name,
      owner: row.owner,
      scope: row.scope as VaultItem["scope"],
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastUsedAt: row.lastUsedAt,
      readable: this.state === "ready" && this.values.has(row.id),
    };
    return row.kind === "env-secret"
      ? { ...base, kind: "env-secret", envName: row.envName ?? "" }
      : { ...base, kind: "api-credential", provider: row.provider ?? "" };
  }

  private record(
    tx: Tx,
    action: VaultAuditAction,
    item: Pick<ItemRow, "id" | "name">,
    extra: { grantId?: string; sessionId?: string | null; detail?: string },
  ): void {
    tx.insert(vaultAudit)
      .values({
        at: this.now(),
        action,
        itemId: item.id,
        itemName: item.name,
        grantId: extra.grantId ?? null,
        sessionId: extra.sessionId ?? null,
        detail: extra.detail ?? null,
      })
      .run();
  }
}

function itemContext(row: Pick<ItemRow, "id" | "owner" | "kind">): SealContext {
  return { id: row.id, owner: row.owner, purpose: row.kind };
}

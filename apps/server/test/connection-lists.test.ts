import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/client";
import { connections } from "../src/db/schema";
import { ConnectionLists } from "../src/services/connections/connection-lists";
import { ConnectionService } from "../src/services/connections/connection-service";
import { ensureLocalOwner } from "../src/services/owner";
import { MemorySecretStore } from "../src/services/secrets";
import { VaultService } from "../src/services/vault/vault-service";

/**
 * A connection's model list is read again by itself: the limits of a model decide how much an
 * agent may read and how long an answer it may ask for, and a list kept from before they were
 * known has none (`docs/foundation.md` §4).
 */

const DAY = 86_400_000;
let dir: string;
let close: () => void;
let now: Date;
/** What the provider answers: a list, or a status. */
let answer: { status: number; data?: unknown[] };
let asked: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-lists-"));
  now = new Date("2026-12-07T10:00:00.000Z");
  answer = { status: 200, data: [{ id: "small" }, { id: "large" }] };
  asked = 0;
});
afterEach(() => {
  close();
  rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  const database = openDatabase(join(dir, "agent-rishi.db"));
  close = () => database.close();
  const owner = ensureLocalOwner(database.db);
  const vault = new VaultService({
    db: database.db,
    keys: new MemorySecretStore(),
    owner,
    allowMemoryKey: true,
  });
  await vault.open();
  const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    if (!new Headers(init?.headers).has("api-subscription-key")) {
      return new Response("{}", { status: 401 });
    }
    asked += 1;
    return new Response(JSON.stringify({ data: answer.data }), { status: answer.status });
  }) as typeof globalThis.fetch;
  const service = new ConnectionService({ db: database.db, vault, owner, fetch, now: () => now });
  const key = vault.create({
    kind: "api-credential",
    name: "Key",
    provider: "sarvam-ai",
    value: "sk-test-0123456789",
  });
  const made = await service.create({
    name: "Paid",
    provider: "sarvam-ai",
    vaultItemId: key.id,
    baseUrl: null,
  } as Parameters<ConnectionService["create"]>[0]);
  const lists = new ConnectionLists({ connections: service, now: () => now });
  return { service, lists, id: made.id, db: database.db, vault };
}

const withLimits = [{ id: "large", context_length: 131_072, max_output_tokens: 8192 }];

describe("a connection's model list", () => {
  it("is read again after a day, and brings the models' limits", async () => {
    const { service, lists, id } = await setup();
    expect(service.get(id)).toMatchObject({ level: "verified" });
    expect(service.get(id).models.every((m) => !m.limits)).toBe(true);
    answer = { status: 200, data: withLimits };
    asked = 0;

    now = new Date(now.getTime() + DAY - 1000);
    await lists.look();
    expect(asked).toBe(0);

    now = new Date(now.getTime() + 1000);
    await lists.look();
    expect(service.get(id).models).toMatchObject([
      { id: "large", limits: { context: 131_072, output: 8192 } },
    ]);
    await lists.look();
    expect(asked).toBe(1);
  });

  it.each([
    ["the key is refused", { status: 401 }],
    ["the provider is down", { status: 503 }],
    ["the provider lists nothing any more", { status: 404 }],
    ["the list is empty", { status: 200, data: [] }],
  ])("stays as it was when %s, and isn't asked again at once", async (_name, bad) => {
    const { service, lists, id } = await setup();
    const before = service.get(id);
    now = new Date(now.getTime() + 2 * DAY);
    answer = bad;
    asked = 0;
    await lists.look();
    expect(asked).toBe(1);
    expect(service.get(id)).toEqual(before);
    await lists.look();
    expect(asked).toBe(1);
    now = new Date(now.getTime() + DAY);
    await lists.look();
    expect(asked).toBe(2);
  });

  it("is left alone when the connection isn't verified", async () => {
    const { lists, id, db } = await setup();
    now = new Date(now.getTime() + 2 * DAY);
    asked = 0;
    db.update(connections).set({ level: "configured" }).where(eq(connections.id, id)).run();
    await lists.look();
    expect(asked).toBe(0);
  });

  it("isn't read with a key whose grant was removed", async () => {
    const { service, lists, id, vault } = await setup();
    const item = service.get(id).vaultItemId as string;
    for (const grant of vault.listGrants(item)) vault.revoke(grant.id);
    now = new Date(now.getTime() + 2 * DAY);
    asked = 0;
    await lists.look();
    expect(asked).toBe(0);
  });

  it("is looked at when the server starts and then every hour, until it stops", async () => {
    vi.useFakeTimers();
    try {
      const { lists } = await setup();
      const look = vi.spyOn(lists, "look").mockResolvedValue();
      lists.start();
      expect(look).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(3 * 3_600_000);
      expect(look).toHaveBeenCalledTimes(4);
      lists.stop();
      vi.advanceTimersByTime(3 * 3_600_000);
      expect(look).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });
});

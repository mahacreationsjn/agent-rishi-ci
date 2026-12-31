import { Connection, type VaultItem } from "@agent-rishi/contracts";
import { describe, expect, it, vi } from "vitest";
import { asItIs } from "../src/services/connections/lost-key";
import type { VaultService } from "../src/services/vault/vault-service";

const NOW = "2026-11-10T10:00:00.000Z";
const CHECKED_AT = "2026-11-10T09:30:00.000Z";
const KEY_ID = `vlt_${"a".repeat(32)}`;
const CONNECTION_ID = `con_${"b".repeat(32)}`;
const OWNER_ID = `own_${"c".repeat(32)}`;

const made = Connection.parse({
  id: CONNECTION_ID,
  name: "Keyed connection",
  provider: "anthropic",
  kind: "api-key",
  baseUrl: null,
  vaultItemId: KEY_ID,
  owner: OWNER_ID,
  scope: "personal",
  createdAt: NOW,
  updatedAt: NOW,
  level: "verified",
  verifiedAt: CHECKED_AT,
  lastCheck: { at: CHECKED_AT, ok: true, message: "Models listed." },
  models: [],
});

type VaultGet = Pick<VaultService, "get">;

describe("connection state after its key is gone", () => {
  it("leaves a connection alone when its key is still granted", () => {
    const get = vi.fn((_id: string): VaultItem => ({}) as VaultItem);
    expect(asItIs(made, true, { get } satisfies VaultGet, NOW)).toBe(made);
    expect(get).not.toHaveBeenCalled();
  });

  it("leaves connections alone below verified, or without a Vault item", () => {
    const get = vi.fn((_id: string): VaultItem => {
      throw new Error("deleted");
    });
    const vault = { get } satisfies VaultGet;

    for (const level of ["configured", "credential_found"] as const) {
      const below = { ...made, level };
      expect(asItIs(below, false, vault, NOW)).toBe(below);
    }
    const noItem = { ...made, vaultItemId: null };
    expect(asItIs(noItem, false, vault, NOW)).toBe(noItem);
    expect(get).not.toHaveBeenCalled();
  });

  it("demotes a verified connection when its grant is missing but the key exists", () => {
    const get = vi.fn((_id: string): VaultItem => ({}) as VaultItem);
    const result = asItIs(made, false, { get }, NOW);

    expect(result).toEqual({
      ...made,
      level: "configured",
      verifiedAt: null,
      lastCheck: {
        at: NOW,
        ok: false,
        message:
          "Its key isn't granted for this connection any more. Choose the key again to grant it.",
      },
    });
    expect(result).not.toBe(made);
    expect(made).toMatchObject({ level: "verified", verifiedAt: CHECKED_AT });
    expect(get).toHaveBeenCalledWith(KEY_ID);
  });

  it("says the key was deleted when the Vault lookup fails", () => {
    const get = vi.fn((_id: string): VaultItem => {
      throw new Error("missing");
    });
    const result = asItIs(made, false, { get }, NOW);

    expect(result).toEqual({
      ...made,
      level: "configured",
      verifiedAt: null,
      lastCheck: {
        at: NOW,
        ok: false,
        message: "Its key was deleted from the Vault. Choose another key.",
      },
    });
  });
});

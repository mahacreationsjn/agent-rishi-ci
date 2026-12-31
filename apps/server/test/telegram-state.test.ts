import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  Action,
  blankState,
  digest,
  nonce,
  parseCallback,
  readTelegramState,
  safeEqual,
  saveTelegramState,
  signCallback,
  type TelegramState,
} from "../src/services/approval-channels/telegram-state";
import { removeTree } from "./support/remove-tree";

const TOKEN = "1234:token";
const OWNER = { userId: 7, binding: "binding-1" };
const TICKET = {
  itemId: "inbox-1",
  revision: "rev-1",
  nonce: "abcdefghijklmnopqrstuv",
  expiresAt: 1762767000000,
  used: false,
};

describe("telegram callback signing", () => {
  it("signs a callback to the compact v1 format", () => {
    expect(signCallback(TOKEN, OWNER, TICKET, "a")).toBe(
      "v1.abcdefghijklmnopqrstuv.a.2EBHSUq5AiydSR3snGOEmQ",
    );
  });

  it("round-trips every action through parseCallback within the callback size limit", () => {
    for (const action of Action.options) {
      const data = signCallback(TOKEN, OWNER, TICKET, action);
      expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
      expect(parseCallback(data)).toEqual({ nonce: TICKET.nonce, action });
    }
  });

  it("changes the signature for any part of the decision or the token", () => {
    const data = signCallback(TOKEN, OWNER, TICKET, "a");
    const mac = (value: string) => value.split(".")[3];
    const variants = [
      signCallback("other-token", OWNER, TICKET, "a"),
      signCallback(TOKEN, { ...OWNER, binding: "binding-2" }, TICKET, "a"),
      signCallback(TOKEN, { ...OWNER, userId: 8 }, TICKET, "a"),
      signCallback(TOKEN, OWNER, { ...TICKET, nonce: "bcdefghijklmnopqrstuvw" }, "a"),
      signCallback(TOKEN, OWNER, { ...TICKET, itemId: "inbox-2" }, "a"),
      signCallback(TOKEN, OWNER, { ...TICKET, revision: "rev-2" }, "a"),
      signCallback(TOKEN, OWNER, { ...TICKET, expiresAt: TICKET.expiresAt + 1 }, "a"),
    ];
    for (const variant of variants) {
      expect(variant).not.toBe(data);
      expect(mac(variant)).not.toBe(mac(data));
    }
    const actions = Action.options.map((action) => mac(signCallback(TOKEN, OWNER, TICKET, action)));
    expect(new Set(actions).size).toBe(Action.options.length);
  });

  it.each([
    ["empty", ""],
    ["wrong version", "v2.abcdefghijklmnopqrstuv.a.2EBHSUq5AiydSR3snGOEmQ"],
    ["unknown action", "v1.abcdefghijklmnopqrstuv.x.2EBHSUq5AiydSR3snGOEmQ"],
    ["uppercase action", "v1.abcdefghijklmnopqrstuv.A.2EBHSUq5AiydSR3snGOEmQ"],
    ["nonce too short", "v1.short.a.2EBHSUq5AiydSR3snGOEmQ"],
    ["nonce too long", "v1.abcdefghijklmnopqrstuvw.a.2EBHSUq5AiydSR3snGOEmQ"],
    ["non-base64url nonce", "v1.abcdefghijklmnopqrstuv+.a.2EBHSUq5AiydSR3snGOEmQ"],
    ["first signature too short", "v1.abcdefghijklmnopqrstuv.a.2EBHSUq5AiydSR3snGOEm"],
    ["first signature too long", "v1.abcdefghijklmnopqrstuv.a.2EBHSUq5AiydSR3snGOEmQx"],
    ["non-base64url signature", "v1.abcdefghijklmnopqrstuv.a.2EBHSUq5AiydSR3snGOEm+Q"],
    ["extra field", "v1.abcdefghijklmnopqrstuv.a.2EBHSUq5AiydSR3snGOEmQ.extra"],
    ["trailing text", "v1.abcdefghijklmnopqrstuv.a.2EBHSUq5AiydSR3snGOEmQ extra"],
    ["leading prefix", "prefix.v1.abcdefghijklmnopqrstuv.a.2EBHSUq5AiydSR3snGOEmQ"],
  ] as const)("rejects malformed callback data: %s", (_name, data) => {
    expect(parseCallback(data)).toBeUndefined();
  });

  it("compares secrets safely and rejects a different length", () => {
    expect(safeEqual("secret", "secret")).toBe(true);
    expect(safeEqual("", "")).toBe(true);
    expect(safeEqual("secret", "secreT")).toBe(false);
    expect(safeEqual("secret", "secrets")).toBe(false);
  });

  it("digests pairing codes with SHA-256 and makes URL-safe nonces", () => {
    expect(digest("hello")).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
    expect(digest("hello")).not.toBe(digest("hello!"));
    expect(nonce()).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(nonce(24)).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(nonce()).not.toBe(nonce());
  });
});

describe("telegram state file", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rishi-telegram-state-"));
  });

  afterEach(() => {
    removeTree(dir);
  });

  it("starts blank when no state was saved", () => {
    expect(readTelegramState(join(dir, "telegram.json"))).toEqual({ version: 1, tickets: [] });
    expect(blankState()).toEqual({ version: 1, tickets: [] });
  });

  it("saves and reads the paired owner, offset, pairing and tickets", () => {
    const path = join(dir, "telegram.json");
    const state: TelegramState = {
      version: 1,
      bot: "rishi_bot",
      offset: 42,
      offsetAt: 1762767000000,
      pairing: { digest: digest("code"), expiresAt: 1762767300000 },
      owner: OWNER,
      tickets: [TICKET],
    };
    saveTelegramState(path, state);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(state);
    expect(readTelegramState(path)).toEqual(state);
  });

  it("reads a blank state from damaged or missing JSON", () => {
    const path = join(dir, "telegram.json");
    for (const content of ["{ not json", "[]", JSON.stringify({ version: 2, tickets: [] })]) {
      writeFileSync(path, content);
      expect(readTelegramState(path)).toEqual(blankState());
    }
  });

  it("refuses a state whose tickets or optional fields are malformed", () => {
    const path = join(dir, "telegram.json");
    const valid = { version: 1, tickets: [TICKET] };
    const badStates = [
      { version: 1 },
      { version: 1, tickets: [{ ...TICKET, nonce: "too-short" }] },
      { version: 1, tickets: [{ ...TICKET, expiresAt: 0 }] },
      { version: 1, tickets: [{ ...TICKET, used: "no" }] },
      { version: 1, tickets: [TICKET], owner: { userId: 0, binding: "b" } },
      { version: 1, tickets: [TICKET], offset: -1 },
      { version: 1, tickets: [TICKET], pairing: { digest: 5, expiresAt: 1 } },
      { version: 1, tickets: [TICKET], extra: true },
    ];
    for (const bad of badStates) {
      writeFileSync(path, JSON.stringify(bad));
      expect(readTelegramState(path), JSON.stringify(bad)).toEqual(blankState());
    }
    writeFileSync(path, JSON.stringify(valid));
    expect(readTelegramState(path)).toEqual(valid);
  });
});

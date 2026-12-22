import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSessions } from "../src/network/local-sessions";
import { removeTree } from "./support/remove-tree";

const TOKEN = "a".repeat(64);
const DAY = 24 * 60 * 60_000;

describe("this computer's browser sessions", () => {
  let dir: string;
  let file: string;
  let now: number;
  const open = (token = TOKEN) =>
    new LocalSessions(
      file,
      token,
      () => 4317,
      () => now,
    );

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rishi-local-sessions-"));
    file = join(dir, "browser-sessions.json");
    now = Date.parse("2026-12-22T00:00:00Z");
  });
  afterEach(() => removeTree(dir));

  it("last over a restart, and only their hashes are saved", () => {
    const cookie = open().create();
    expect(open().verify(cookie)).toBe(true);
    expect(open().verify(`${cookie}x`)).toBe(false);
    expect(open().verify(undefined)).toBe(false);
    expect(readFileSync(file, "utf8")).not.toContain(cookie);
  });

  it("end when signed out, after 90 days, and with a new install token", () => {
    const sessions = open();
    const [one, two] = [sessions.create(), sessions.create()];
    sessions.revoke(one);
    expect([open().verify(one), open().verify(two)]).toEqual([false, true]);
    expect(open("b".repeat(64)).verify(two)).toBe(false);
    now += 91 * DAY;
    expect(open().verify(two)).toBe(false);
  });

  it("keep the newest when there are very many, and none from a damaged file", () => {
    const sessions = open();
    const first = sessions.create();
    const last = Array.from({ length: 200 }, () => sessions.create()).at(-1);
    expect([sessions.verify(first), sessions.verify(last)]).toEqual([false, true]);
    writeFileSync(file, "{");
    expect(open().verify(last)).toBe(false);
  });
});

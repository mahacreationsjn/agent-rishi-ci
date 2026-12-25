import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findProgram } from "../src/main/find-program";
import { allowPermission } from "../src/main/security";
import { isSecureServerUrl } from "../src/main/server-bridge";

describe("another computer's server in the window", () => {
  const origin = "https://box.example";
  const may = (permission: string, own: boolean) =>
    allowPermission(permission, `${origin}/`, origin, ["audio"], own);

  it("gets no clipboard to read and no microphone by itself", () => {
    expect([may("clipboard-read", true), may("media", true)]).toEqual([true, true]);
    expect([may("clipboard-read", false), may("media", false)]).toEqual([false, false]);
    expect(may("notifications", false)).toBe(true);
  });

  it("is told from this computer by its address, not by how its name starts", () => {
    for (const url of [
      "http://127.0.0.1:1",
      "http://127.8.8.8",
      "http://localhost",
      "http://[::1]:2",
    ])
      expect(isSecureServerUrl(url), url).toBe(true);
    for (const url of ["http://127.0.0.1.example.com", "http://127.example", "http://10.0.0.1"])
      expect(isSecureServerUrl(url), url).toBe(false);
  });
});

describe("a program the app starts", () => {
  it("is the one on PATH, never one in a folder relative to where the app runs", () => {
    const dir = mkdtempSync(join(tmpdir(), "rishi-find-"));
    const windows = process.platform === "win32";
    const name = windows ? "ssh.exe" : "ssh";
    const tools = join(dir, "tools");
    mkdirSync(tools);
    writeFileSync(join(dir, name), "");
    writeFileSync(join(tools, name), "");
    const cwd = process.cwd();
    const separator = windows ? ";" : ":";
    try {
      process.chdir(dir);
      const env = { PATH: [".", "", tools].join(separator), SystemRoot: dir };
      expect(findProgram("ssh", env)).toBe(join(tools, name));
      expect(findProgram("ssh", { PATH: ".", SystemRoot: dir })).toBeNull();
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

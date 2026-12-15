import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceFsHost } from "../src/workspace/fs";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("files outside a session's folder", () => {
  it("blocks WorkspaceFsHost (fs.read / fs.write / fs.list) outside the project root", () => {
    const base = mkdtempSync(join(tmpdir(), "agent-rishi-fs-adv-"));
    cleanup.push(base);
    const projA = join(base, "proj-a");
    const projB = join(base, "proj-b");
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });
    writeFileSync(join(projA, "ok.txt"), "hello");
    writeFileSync(join(projB, "secret.txt"), "top-secret");

    const fsHost = new WorkspaceFsHost(join(base, "runner-home"));
    const readOk = fsHost.execute({
      name: "fs.read",
      root: projA,
      path: "ok.txt",
    });
    expect(Buffer.from(readOk.data, "base64").toString("utf8")).toBe("hello");

    expect(() =>
      fsHost.execute({
        name: "fs.read",
        root: projA,
        path: "../proj-b/secret.txt",
      }),
    ).toThrow();

    expect(() =>
      fsHost.execute({
        name: "fs.write",
        root: projA,
        path: "../proj-b/pwn.txt",
        data: Buffer.from("pwned").toString("base64"),
      }),
    ).toThrow();
  });
});

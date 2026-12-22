import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { RUNNER_PROTOCOL_VERSION } from "@agent-rishi/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { removeTree } from "../../server/test/support/remove-tree";
import { homeFromArgs } from "../src/launcher";
import { resolveRunnerStartLaunch } from "../src/runner-start";

/** `runner-link --start`, which a server runs on a WSL or SSH target (`docs/remote-runners.md` §8). */

const mainTs = join(import.meta.dirname, "../src/main.ts");
const tsx = resolveRunnerStartLaunch({ home: "/x", preferSource: true }).args[1] as string;
const children: ChildProcess[] = [];
let home: string;

/** Start the link; resolves with its first line on stdout, or its exit code. */
function link(...args: string[]): Promise<string | number | null> {
  const child = spawn(
    process.execPath,
    ["--import", tsx, mainTs, "runner-link", "--home", home, ...args],
    { cwd: tmpdir(), stdio: ["pipe", "pipe", "pipe"] },
  );
  children.push(child);
  return new Promise((resolve) => {
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("\n")) resolve(out.slice(0, out.indexOf("\n")));
    });
    child.once("exit", (code) => resolve(code));
    const hello = {
      type: "hello",
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      serverVersion: "0.0.0",
    };
    child.stdin.on("error", () => undefined); // it may exit before reading
    child.stdin.write(`${JSON.stringify(hello)}\n`);
  });
}

const lock = () =>
  JSON.parse(readFileSync(join(home, "runner", "runner.json"), "utf8")) as { pid: number };

// A CLI the runner asked something may hold its folder for a while on Windows.
afterEach(async () => {
  for (const child of children.splice(0)) child.kill();
  if (existsSync(join(home, "runner", "runner.json"))) process.kill(lock().pid, "SIGTERM");
  await removeTree(home);
}, 60_000);

describe("agent-rishi runner-link --start", () => {
  it("starts the runner when none runs, and reuses it after that", async () => {
    home = mkdtempSync(join(tmpdir(), "agent-rishi-link-start-"));
    expect(await link()).toBe(3);
    // Whatever the runner answers first, it is a protocol frame and stdout holds nothing else.
    const first = await link("--start", "--backend", "ssh", "--fake");
    expect(JSON.parse(first as string)).toMatchObject({ type: "welcome", backend: "ssh" });
    const { pid } = lock();
    await link("--start", "--backend", "ssh", "--fake");
    expect(lock().pid).toBe(pid);
  }, 60_000);

  it("refuses a backend it doesn't know", async () => {
    home = mkdtempSync(join(tmpdir(), "agent-rishi-link-start-"));
    expect(await link("--start", "--backend", "moon")).toBe(2);
    expect(existsSync(join(home, "runner"))).toBe(false);
  }, 30_000);

  it("loads the real providers, and Fake only when asked", () => {
    home = mkdtempSync(join(tmpdir(), "agent-rishi-link-start-"));
    const plain = resolveRunnerStartLaunch({ home, backend: "ssh" }).args;
    expect(plain).not.toContain("--no-builtin");
    expect(plain).not.toContain("--fake");
    expect(resolveRunnerStartLaunch({ home, backend: "ssh", fake: true }).args).toContain("--fake");
  });
});

it("reads ~/ in --home as the user's home, also where no shell expands it", () => {
  home = mkdtempSync(join(tmpdir(), "agent-rishi-link-start-"));
  expect(homeFromArgs(["--home", "~/ws/.runner"])).toBe(join(homedir(), "ws", ".runner"));
  expect(homeFromArgs(["--home=~/ws"])).toBe(join(homedir(), "ws"));
});

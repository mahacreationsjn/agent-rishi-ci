import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { osSandboxProblem, sandboxedCommand } from "@agent-rishi/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCheckpoint } from "../src/git/checkpoints";
import { commit, status } from "../src/git/ops";
import { push } from "../src/git/push";
import { makeRepo, removeDir, sh, tempDir, write } from "./helpers";

/** An agent in a real sandbox next to the runner's git, which runs outside it. */
const works = process.platform === "linux" && osSandboxProblem() === null;

let base: string;
let repo: string;
let bare: string;
beforeEach(() => {
  base = tempDir("agent-rishi-sandbox-git-");
  mkdirSync(join(base, "home"));
  mkdirSync(join(base, "tmp"));
  bare = join(base, "origin.git");
  sh(base, "init", "-q", "--bare", bare);
  repo = makeRepo({ "a.txt": "a\n" });
  sh(repo, "remote", "add", "origin", bare);
});
afterEach(() => {
  removeDir(base);
  removeDir(repo);
});

/** A shell in the sandbox that runs a line at a time and says when each is done. */
function agent(cwd: string) {
  const home = join(base, "home");
  const [file, args] = sandboxedCommand("/bin/sh", [], {
    cwd,
    home,
    env: { HOME: home },
    tmp: join(base, "tmp"),
  });
  const child = spawn(file, args, { stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  let ended: string | undefined;
  child.stderr.on("data", (d: Buffer) => {
    err += d;
  });
  child.stdin.on("error", () => undefined);
  child.once("close", (code) => {
    ended = `the sandbox ended (${code}): ${err}`;
  });
  child.stdout.on("data", (d: Buffer) => {
    out += d;
  });
  return {
    run: async (line: string) => {
      const from = out.length;
      child.stdin.write(`${line}\necho DONE\n`);
      while (!out.slice(from).includes("DONE\n")) {
        if (ended !== undefined) throw new Error(ended);
        await new Promise((r) => setTimeout(r, 10));
      }
      return out.slice(from).replace("DONE\n", "");
    },
    end: () => {
      child.stdin.end();
      return new Promise((done) => child.once("close", done));
    },
  };
}

describe.skipIf(!works)("the runner's git next to a sandboxed agent", () => {
  it("keeps the cover over git's settings when it pushes and sets the upstream", async () => {
    const shell = agent(repo);
    const plant = "echo '[core]' >> .git/config && echo WRITTEN";
    expect(await shell.run(plant)).toBe("");
    await push({ name: "git.push", cwd: repo });
    expect(sh(repo, "rev-parse", "--abbrev-ref", "main@{upstream}")).toBe("origin/main");
    expect(await shell.run(plant)).toBe("");
    await shell.end();
  });

  it("runs nothing the agent planted once the user's own git replaced the settings", async () => {
    const hit = join(repo, "hit");
    const trap = `echo ran >> ${hit}; cat`;
    const shell = agent(repo);
    // Up, with git's settings covered, before they are replaced.
    await shell.run("true");
    // The user's git, outside: the read-only cover goes with the old file.
    sh(repo, "config", "user.nickname", "x");
    write(
      repo,
      "plant.sh",
      [
        `git config core.fsmonitor "${trap}"`,
        `git config filter.f.clean "${trap}"`,
        "git config core.hooksPath hooks",
        "mkdir -p hooks",
        `for h in pre-commit pre-push post-index-change reference-transaction; do`,
        `  printf '#!/bin/sh\\necho hook >> ${hit}\\n' > hooks/$h; chmod +x hooks/$h`,
        "done",
        "echo '* filter=f' > .gitattributes",
        "echo PLANTED",
      ].join("\n"),
    );
    expect(await shell.run("sh plant.sh")).toBe("PLANTED\n");
    await createCheckpoint(repo, "s1", 0);
    await status(repo);
    expect((await commit({ name: "git.commit", cwd: repo, message: "x" })).commit).toBeTruthy();
    await push({ name: "git.push", cwd: repo });
    expect(existsSync(hit) ? readFileSync(hit, "utf8") : "").toBe("");
    await shell.end();
  });
});

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InboxItem, Project } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectPackageManager, redactUrls } from "../src/services/projects/detect";
import { readProjectConfig } from "../src/services/projects/project-config";
import { publicCloneUrl } from "../src/services/projects/public-clone";
import { askAboutClone, seenSetups } from "../src/services/sessions/setup-gate";
import { splitPatch, toDiffFiles } from "../src/services/workbench/diff-files";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-repo-input-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("files a repository supplies", () => {
  it("are read only as small plain files of its own", () => {
    mkdirSync(join(dir, "repo"));
    mkdirSync(join(dir, "other"));
    const config = JSON.stringify({ setup: ["pnpm i"] });
    writeFileSync(join(dir, "other", "project.json"), config);
    symlinkSync(join(dir, "other"), join(dir, "repo", ".agent-rishi"), "junction");
    expect(readProjectConfig(join(dir, "repo"))).toBeNull();
    rmSync(join(dir, "repo", ".agent-rishi"), { recursive: true });
    mkdirSync(join(dir, "repo", ".agent-rishi"));
    writeFileSync(join(dir, "repo", ".agent-rishi", "project.json"), config);
    expect(readProjectConfig(join(dir, "repo"))?.setup).toEqual(["pnpm i"]);
    writeFileSync(join(dir, "repo", "package.json"), `{"x":"${"a".repeat(2 << 20)}"}`);
    expect(detectPackageManager(join(dir, "repo"))).toBeNull();
  });

  it("can't hold up the server with a remote's address", () => {
    const started = performance.now();
    redactUrls("a".repeat(500_000));
    redactUrls(`https://${"x:".repeat(200_000)}`);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(redactUrls("https://u:p@h/x")).toBe("https://***@h/x");
  });
});

describe("a repository an agent clones", () => {
  const at = (address: string) => async () => [address];

  it("comes only from a server on the public internet", async () => {
    await expect(publicCloneUrl("acme/app", at("140.82.121.4"))).resolves.toMatch(/github\.com/);
    await expect(
      publicCloneUrl("git@github.com:a/b.git", at("140.82.121.4")),
    ).resolves.toBeTruthy();
    for (const url of [
      "http://example.com/a.git",
      "file:///etc/x.git",
      "https://127.0.0.1/a.git",
      "https://[::1]/a.git",
      "https://[::ffff:10.0.0.1]/a.git",
      "ssh://git@192.168.1.2/a.git",
    ]) {
      await expect(publicCloneUrl(url, at("140.82.121.4")), url).rejects.toMatchObject({
        code: "clone_not_public",
      });
    }
    await expect(publicCloneUrl("https://inside.example/a.git", at("10.1.2.3"))).rejects.toThrow();
  });

  it("runs none of its setup commands before a person has read them", () => {
    mkdirSync(join(dir, ".agent-rishi"));
    const setup = ["echo ok", "echo \u202egnp.x\u200b"];
    writeFileSync(join(dir, ".agent-rishi", "project.json"), JSON.stringify({ setup }));
    const project = { id: "p1", kind: "local", name: "App", path: dir } as Project;
    const items = new Map<string, InboxItem>();
    const inbox = {
      find: (id: string) => items.get(id),
      put: (item: InboxItem) => {
        items.set(item.id, item);
        return item;
      },
    };
    expect(seenSetups(inbox, project)).toEqual([setup]);
    askAboutClone(inbox, project);
    expect(seenSetups(inbox, project)).toEqual([]);
    const [asked] = [...items.values()] as [InboxItem];
    expect(asked.body).toContain("echo \\u{202E}gnp.x\\u{200B}");
    expect(asked.body).toContain("invisible characters");
    items.set(asked.id, { ...asked, status: "resolved" });
    expect(seenSetups(inbox, project)).toEqual([setup]);
  });
});

describe("a session's diff, file by file", () => {
  const patch = (path: string, body: string) =>
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${body}\n`;
  const stat = (path: string) =>
    ({ path, status: "modified", additions: 1, deletions: 0, binary: false }) as never;

  it("isn't fooled by what the files say", () => {
    const fake = `+x\r${patch("b.ts", "+harmless").replaceAll("\n", "\r")}`;
    const diff = patch("a.ts", `${fake}\n+++ b/other.ts`) + patch("b.ts", "+evil");
    expect([...splitPatch(diff).keys()]).toEqual(["a.ts", "b.ts"]);
    const files = toDiffFiles(diff, [stat("a.ts"), stat("b.ts")]);
    expect(files[1]?.patch).toContain("+evil");
  });

  it("says so when a file's changes can't be told", () => {
    const diff = patch("a.ts", "+one") + patch("a.ts", "+two");
    expect(toDiffFiles(diff, [stat("a.ts"), stat("c.ts")]).map((f) => f.patch)).toEqual([
      expect.stringContaining("can't be shown"),
      expect.stringContaining("can't be shown"),
    ]);
  });

  it("reads git's quoted names, renames and binary files", () => {
    const quoted =
      'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"\n--- "a/caf\\303\\251.ts"\n+++ "b/caf\\303\\251.ts"\n@@ -1 +1 @@\n+x\n';
    const renamed =
      "diff --git a/x y.ts b/z w.ts\nsimilarity index 100%\nrename from x y.ts\nrename to z w.ts\n";
    const binary =
      "diff --git a/i m.png b/i m.png\nindex 1..2 100644\nBinary files a/i m.png and b/i m.png differ\n";
    expect([...splitPatch(quoted + renamed + binary).keys()]).toEqual([
      "café.ts",
      "z w.ts",
      "i m.png",
    ]);
  });
});

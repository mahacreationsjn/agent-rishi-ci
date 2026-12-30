import { createHash } from "node:crypto";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TeamRun, teamApprovalInboxId } from "@agent-rishi/contracts";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { teamBackground } from "../src/db/schema";
import { finished, teamProject } from "./support/team-project";

const wait = { timeout: 8_000, interval: 25 };
const role = (id: string, over: object = {}) => ({
  kind: "role_template",
  version: 1,
  id,
  name: id,
  instructions: "Look",
  model: { capability: "code-agent" },
  rights: ["read-repository"],
  report: [{ name: "notes", type: "string" }],
  ...over,
});
const team = (over: object = {}) => ({
  kind: "team",
  version: 1,
  id: "council",
  name: "Council",
  steps: [
    { kind: "role", id: "first", role: "reader" },
    { kind: "role", id: "second", role: "critic", inputs: ["first"] },
    { kind: "owner_approval", id: "sign-off", title: "Decide" },
  ],
  ...over,
});
/** What a role was given as data: the last part of its prompt that is JSON. */
const given = (prompt: string) =>
  JSON.parse(prompt.split("\n\n").find((part) => part.startsWith('{"goal"')) ?? "null") as {
    background?: { path: string; text: string }[];
  };
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

let env: Awaited<ReturnType<typeof teamProject>>;
const put = (path: string, text: string | Buffer) => {
  mkdirSync(dirname(join(env.repo, path)), { recursive: true });
  writeFileSync(join(env.repo, path), text);
};
const answers = () => env.run(({ provider }) => finished(provider, { notes: "Fine" }));
const atGate = async (service: ReturnType<typeof answers>["service"], id: string) =>
  expect.poll(() => service.get(id).status, wait).toBe("awaiting_approval");

/** A project with `docs/plan.md` committed, and a team of two roles. */
async function project(definition: object, over = {}) {
  env = await teamProject({ isGitRepo: true, ...over });
  env.write("reader", role("reader"));
  env.write("critic", role("critic"));
  env.write("council", definition);
  env.git("init", "-q", "-b", "main");
  env.git("config", "core.autocrlf", "false");
  put("docs/plan.md", "The plan\n");
  env.git("add", ".");
  env.git("commit", "-q", "-m", "one");
}
afterEach(() => env.close());

describe("the same code for every role", () => {
  beforeEach(() => project(team({ code: "commit" })));

  it("gives every role the commit the run started on, also when the project moves on", async () => {
    const commit = env.git("rev-parse", "HEAD");
    const { service, starts } = env.run(({ provider }, number) => {
      if (number === 1) {
        put("later.md", "Later");
        env.git("add", ".");
        env.git("commit", "-q", "-m", "two");
      }
      return finished(provider, { notes: "Fine" });
    });
    const run = await service.startRun(env.projectId, "council", "Judge it");
    expect(run.code).toEqual({ commit, uncommitted: 0 });
    await atGate(service, run.id);
    expect(env.git("rev-parse", "HEAD")).not.toBe(commit);
    expect(starts.map((start) => start.commit)).toEqual([commit, commit]);
    for (const { prompt } of starts) expect(prompt).toContain(`checkout of commit ${commit}`);
  });

  it("counts what isn't committed, and tells the owner on the approval card", async () => {
    put("docs/plan.md", "Another plan\n");
    put("new.md", "New");
    const { service } = answers();
    const run = await service.startRun(env.projectId, "council", "Judge it");
    expect(run.code?.uncommitted).toBe(2);
    await atGate(service, run.id);
    const card = env.server.services.inbox.find(teamApprovalInboxId(run.id));
    expect(card?.body).toContain("2 uncommitted changes aren't in it");
  });

  it("gives the commit to every validator of a parallel step", async () => {
    env.write("reader", {
      ...role("reader"),
      report: ["stance", "evidence", "assumptions", "summary"]
        .map((name) => ({ name, type: "string" }))
        .concat({ name: "confidence", type: "number" }),
    });
    const families = ["gpt", "claude"];
    const steps = [{ kind: "parallel_validate", id: "judge", role: "reader", families }];
    env.write("council", team({ code: "commit", context: ["docs/plan.md"], steps }));
    const verdict = {
      stance: "support",
      confidence: 1,
      evidence: "",
      assumptions: "",
      summary: "",
    };
    const offered = families.map((id) => ({ id, label: id, efforts: [] }));
    const { service, starts } = env.run(({ provider }) => finished(provider, verdict), {
      opencode: offered,
    });
    const run = await service.startRun(env.projectId, "council", "Judge it");
    await expect.poll(() => service.get(run.id).status, wait).toBe("completed");
    expect(starts.map(({ commit }) => commit)).toEqual([run.code?.commit, run.code?.commit]);
    for (const { prompt } of starts) {
      expect(given(prompt).background).toEqual([{ path: "docs/plan.md", text: "The plan\n" }]);
    }
  });

  it("starts nothing in a project without a commit", async () => {
    rmSync(join(env.repo, ".git"), { recursive: true, force: true });
    env.git("init", "-q", "-b", "main");
    const { service } = answers();
    await expect(service.startRun(env.projectId, "council", "Judge it")).rejects.toThrow(
      /no commit/,
    );
    expect(service.list(env.projectId)).toEqual([]);
  });
});

describe("where a commit can't be read by every role", () => {
  const reason = () => env.catalog.list(env.projectId).teams[0]?.unavailable;

  it("refuses a project without Git when the file is read", async () => {
    await project(team({ code: "commit" }), { isGitRepo: false });
    expect(reason()).toMatch(/needs a project with Git/);
    env.write("council", team({ context: ["docs/plan.md"] }));
    expect(reason()).toBeNull();
  });

  it("refuses a role that writes code, whose work would go with its checkout", async () => {
    await project(team({ code: "commit" }));
    env.write("critic", role("critic", { rights: ["read-repository", "write-code"] }));
    expect(reason()).toMatch(/critic.*writes code/);
    env.write("council", team());
    expect(reason()).toBeNull();
  });

  it("wants the commit pushed when the project's agents work in a clone", async () => {
    await project(team({ code: "commit" }), { execution: { backend: "docker" } });
    const { service } = answers();
    const start = () => service.startRun(env.projectId, "council", "Judge it");
    await expect(start()).rejects.toThrow(/isn't pushed/);
    env.git("update-ref", "refs/remotes/origin/main", "HEAD");
    expect((await start()).code?.commit).toBe(env.git("rev-parse", "HEAD"));
  });
});

describe("the same background for every role", () => {
  it("reads the folder's files once, and gives every role that text", async () => {
    await project(team({ context: ["docs/plan.md", "docs/తెలుగు.md"] }));
    put("docs/plan.md", "Changed, not committed\n");
    put("docs/తెలుగు.md", "ప్రణాళిక");
    const { service, starts } = env.run(({ provider }) => {
      put("docs/plan.md", "Changed again\n");
      return finished(provider, { notes: "Fine" });
    });
    const run = await service.startRun(env.projectId, "council", "Judge it");
    expect(run.code).toBeUndefined();
    expect(run.background).toEqual([
      { path: "docs/plan.md", bytes: 23, sha256: sha256("Changed, not committed\n") },
      { path: "docs/తెలుగు.md", bytes: 24, sha256: sha256("ప్రణాళిక") },
    ]);
    await atGate(service, run.id);
    expect(starts).toHaveLength(2);
    for (const { prompt, commit } of starts) {
      expect(commit).toBeUndefined();
      expect(given(prompt).background).toEqual([
        { path: "docs/plan.md", text: "Changed, not committed\n" },
        { path: "docs/తెలుగు.md", text: "ప్రణాళిక" },
      ]);
    }
    // The run is saved with every event: it names the files and never carries their text.
    expect(JSON.stringify(env.saved)).not.toContain("Changed, not committed");
  });

  it("reads them from the commit when the roles do", async () => {
    const context = ["docs/తెలుగు.md", "docs/plan.md"];
    await project(team({ code: "commit", context }));
    put("docs/తెలుగు.md", "ప్రణాళిక");
    env.git("add", ".");
    env.git("commit", "-q", "-m", "two");
    put("docs/plan.md", "Not committed\n");
    const { service, starts } = answers();
    const run = await service.startRun(env.projectId, "council", "Judge it");
    await atGate(service, run.id);
    // In the order the team file has them, which isn't Git's.
    expect(given(starts[0]?.prompt ?? "").background).toEqual([
      { path: "docs/తెలుగు.md", text: "ప్రణాళిక" },
      { path: "docs/plan.md", text: "The plan\n" },
    ]);
    expect(run.background?.[1]?.sha256).toBe(sha256("The plan\n"));
  });

  it("gives a team without the fields what it got before", async () => {
    await project(team());
    const { service, starts } = answers();
    const run = await service.startRun(env.projectId, "council", "Judge it");
    await atGate(service, run.id);
    expect("code" in run || "background" in run).toBe(false);
    expect(starts[0]?.commit).toBeUndefined();
    expect(starts[0]?.prompt).not.toMatch(/background|checkout/);
    const card = env.server.services.inbox.find(teamApprovalInboxId(run.id));
    expect(card?.body).not.toMatch(/commit|background/i);
  });

  it("counts them into the size of the input, by name", async () => {
    await project(team({ context: ["docs/plan.md"] }));
    put("docs/plan.md", "x".repeat(150_000));
    env.window = 100_000;
    const { service, starts } = answers();
    const run = await service.startRun(env.projectId, "council", "Judge it");
    await expect.poll(() => service.get(run.id).status, wait).toBe("queued");
    expect(service.get(run.id).reason).toMatch(
      /^input_too_large:\d+:30000:background files=50\d{3}$/,
    );
    expect(starts).toEqual([]);
  });

  it("stops when the kept text isn't the one the run began with", async () => {
    await project(team({ context: ["docs/plan.md"] }));
    const { db } = env.server.services;
    const { service, starts } = env.run(({ provider }) => finished(provider, { notes: "Fine" }));
    const starting = service.startRun(env.projectId, "council", "Judge it");
    const run: TeamRun = await starting;
    db.update(teamBackground).set({ text: "Other" }).where(eq(teamBackground.runId, run.id)).run();
    await expect.poll(() => service.get(run.id).reason, wait).toBe("background_changed");
    expect(service.get(run.id).status).toBe("queued");
    expect(starts).toEqual([]);
  });

  it("isn't left out when a run is made without reading it", async () => {
    await project(team({ context: ["docs/plan.md"] }));
    const { service } = answers();
    expect(() => service.create(env.projectId, "council", "Judge it")).toThrow(/startRun/);
  });
});

describe("files that are never background", () => {
  const refuses = async (context: string[], why: RegExp, code?: "commit") => {
    env.write("council", team({ context, ...(code ? { code } : {}) }));
    const { service } = answers();
    await expect(service.startRun(env.projectId, "council", "Judge it")).rejects.toThrow(why);
    expect(service.list(env.projectId)).toEqual([]);
    await service.stop();
  };
  beforeEach(() => project(team()));

  it("refuses what isn't a text file of the project", async () => {
    put("docs/picture.png", Buffer.from([0x89, 0x50, 0xff, 0xfe, 0x00]));
    put("docs/latin.md", Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    env.git("add", ".");
    env.git("commit", "-q", "-m", "files");
    put("docs/uncommitted.md", "New");
    for (const code of [undefined, "commit"] as const) {
      await refuses(["docs/none.md"], /docs\/none\.md/, code);
      await refuses(["docs"], /docs/, code);
      await refuses(["docs/picture.png"], /isn't text/, code);
      await refuses(["docs/latin.md"], /isn't text/, code);
    }
    await refuses(["docs/uncommitted.md"], /docs\/uncommitted\.md.*commit/, "commit");
  });

  it("refuses a file reached through a link out of the project", async () => {
    const outside = join(env.repo, "..", "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "a.md"), "Elsewhere");
    symlinkSync(outside, join(env.repo, "linked"), "junction");
    await refuses(["linked/a.md"], /outside the project/);
    // Git's own folder by another name: its settings can hold a token.
    symlinkSync(join(env.repo, ".git"), join(env.repo, "inner"), "junction");
    await refuses(["inner/config"], /outside the project/);
  });

  it("refuses a link that is committed", async () => {
    const blob = env.git("hash-object", "-w", "docs/plan.md");
    env.git("update-index", "--add", "--cacheinfo", `120000,${blob},docs/link.md`);
    env.git("commit", "-q", "-m", "link");
    await refuses(["docs/link.md"], /docs\/link\.md/, "commit");
  });

  it("refuses a file of secrets when the file is read, and one that holds a Vault value", async () => {
    env.write("council", team({ context: ["deploy/.env"] }));
    expect(env.catalog.list(env.projectId).teams[0]?.unavailable).toMatch(/secrets/);
    put("docs/setup.md", "The key is vault-value-123.");
    env.git("add", ".");
    env.git("commit", "-q", "-m", "setup");
    env.vaultValues.push("vault-value-123");
    for (const code of [undefined, "commit"] as const) {
      await refuses(["docs/setup.md"], /setup\.md" holds a value from your Vault/, code);
    }
  });

  it("refuses more than 200 KB together", async () => {
    put("docs/a.md", "a".repeat(120 * 1024));
    put("docs/b.md", "b".repeat(80 * 1024));
    put("docs/c.md", "c");
    env.git("add", ".");
    env.git("commit", "-q", "-m", "big");
    for (const code of [undefined, "commit"] as const) {
      await refuses(["docs/a.md", "docs/b.md", "docs/c.md"], /200 KB/, code);
    }
    env.write("council", team({ context: ["docs/a.md", "docs/b.md"] }));
    const { service } = answers();
    const run = await service.startRun(env.projectId, "council", "Judge it");
    expect(run.background?.map(({ bytes }) => bytes)).toEqual([120 * 1024, 80 * 1024]);
  });
});

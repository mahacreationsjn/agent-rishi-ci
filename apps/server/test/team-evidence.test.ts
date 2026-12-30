import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, EvidenceMark, ToolCallItem } from "@agent-rishi/contracts";
import { RoleTemplateFile, teamApprovalInboxId } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionPlanningModels } from "../src/services/teams/planning-models";
import { citationLook, citationRules } from "../src/services/teams/team-evidence";
import { sampleSession } from "./helpers";
import { type RoleStart, teamProject } from "./support/team-project";

const wait = { timeout: 8_000, interval: 25 };
const call = (over: object) =>
  ({ id: "i", kind: "tool_call", status: "completed", toolName: "t", ...over }) as ToolCallItem;
const output = (text: string) => ({ output: { text, truncated: false } });

describe("whether a session opened what its report cites", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "agent-rishi-cited-"));
    mkdirSync(join(cwd, "src", "my docs"), { recursive: true });
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");
    writeFileSync(join(cwd, "src", "a.ts"), lines(100));
    writeFileSync(join(cwd, "src", "b.ts"), lines(100));
    writeFileSync(join(cwd, "src", "my docs", "plan.md"), lines(5));
    writeFileSync(join(cwd, "README.md"), lines(20));
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  const marks = (calls: ToolCallItem[], refs: string[]) =>
    refs.map((ref) => citationLook(cwd, calls)(ref));

  it("knows a file it read, however the path is written", () => {
    const read = call({ toolKind: "file_read", path: join(cwd, "src", "a.ts") });
    const same = ["src/a.ts", "./src/a.ts:10", "src\\a.ts:10-20", `${join(cwd, "src", "a.ts")}:3`];
    expect(marks([read], [...same, "src/a.ts#L10-L20", "`src/a.ts:10`"])).toEqual(
      Array(6).fill("opened"),
    );
    expect(marks([read], ["src/b.ts", "a.ts"])).toEqual(["not_opened", "not_found"]);
    const relative = call({ toolKind: "file_read", path: "src/my docs/plan.md" });
    expect(marks([relative], ["src/my docs/plan.md:2"])).toEqual(["opened"]);
    const failed = { ...read, status: "failed" } as ToolCallItem;
    expect(marks([failed], ["src/a.ts"])).toEqual(["not_opened"]);
  });

  it("knows which part of it was read", () => {
    const part = call({ toolKind: "file_read", path: "src/a.ts", startLine: 10, endLine: 30 });
    expect(marks([part], ["src/a.ts:5", "src/a.ts:5-12", "src/a.ts:31-40", "src/a.ts"])).toEqual([
      "not_opened",
      "opened",
      "not_opened",
      "opened",
    ]);
  });

  it("knows several places of one file in one ref: all of them have to be opened", () => {
    const part = call({ toolKind: "file_read", path: "src/a.ts", startLine: 10, endLine: 30 });
    const forms = [
      "src/a.ts:12-14,20-25",
      "src/a.ts:12, 20",
      "src/a.ts#L12-L14,L20",
      "src/a.ts:12–14",
    ];
    expect(marks([part], [...forms, "src/a.ts:L12-L14", "src/a.ts:12:5"])).toEqual(
      Array(6).fill("opened"),
    );
    expect(marks([part], ["src/a.ts:12-14,40-50", "src/a.ts:12,101"])).toEqual([
      "not_opened",
      "not_found",
    ]);
  });

  it("knows places of several files in one ref: the worst of them counts", () => {
    const a = call({ toolKind: "file_read", path: "src/a.ts" });
    const b = call({ toolKind: "file_read", path: "src/b.ts" });
    const both = [
      "src/a.ts:12; src/b.ts:3-5",
      "src/a.ts:12-14,20, src/b.ts",
      "src/a.ts:1, 2;src/b.ts",
    ];
    expect(marks([a, b], both)).toEqual(Array(3).fill("opened"));
    expect(marks([a], both)).toEqual(Array(3).fill("not_opened"));
    expect(marks([a, b], ["src/a.ts:12; src/none.ts:3"])).toEqual(["not_found"]);
    const page = call({ toolKind: "web", url: "https://x.example/a;b,c", ...output("# A") });
    expect(marks([page], ["https://x.example/a;b,c"])).toEqual(["opened"]);
  });

  it("knows lines a search showed, and that a list of names shows nothing", () => {
    const search = (text: string, path?: string) =>
      call({ toolKind: "search", query: "x", ...(path ? { path } : {}), ...output(text) });
    const cited = ["src/a.ts:12", "src/a.ts:50", "src/a.ts:11-13", "src/b.ts:12"];
    const opened = ["opened", "not_opened", "opened", "not_opened"];
    // Over several files, over one file, and grouped by file, as the CLIs print them.
    expect(marks([search("src\\a.ts:12:const x\nsrc\\a.ts-13-more")], cited)).toEqual(opened);
    expect(marks([search("12:const x\n13-more\n14-more", join(cwd, "src/a.ts"))], cited)).toEqual(
      opened,
    );
    const grouped = `Found 2 matches\n${cwd}\\src\\a.ts:\n  Line 12: const x\n\n${cwd}\\README.md:\n  Line 2: x`;
    expect(marks([search(grouped)], cited)).toEqual(opened);
    expect(marks([search("src/a.ts\nsrc/b.ts")], ["src/a.ts", "src/b.ts:1"])).toEqual([
      "not_opened",
      "not_opened",
    ]);
    // Another file whose name ends the same is another file.
    expect(marks([search("lib/src/a.ts:12:x")], ["src/a.ts:12"])).toEqual(["not_opened"]);
  });

  it("knows what a command printed", () => {
    const run = (command: string, text: string) =>
      call({ toolKind: "command", command, ...output(text) });
    const cited = ["src/a.ts:12", "src/b.ts:12"];
    expect(marks([run("Get-Content -Path src\\a.ts", "line 1\nline 2")], cited)).toEqual([
      "opened",
      "not_opened",
    ]);
    // Both are named, and only one had a match.
    expect(marks([run("rg -n x src/a.ts src/b.ts", "src/a.ts:12:x")], cited)).toEqual([
      "opened",
      "not_opened",
    ]);
    expect(
      marks([run("rg -n x src/a.ts", "3:x\n12:x\n40:x")], ["src/a.ts:12", "src/a.ts:13"]),
    ).toEqual(["opened", "not_opened"]);
    expect(marks([run("Get-Content src/a.ts", "")], ["src/a.ts"])).toEqual(["not_opened"]);
  });

  it("says when there is no such place in the project", () => {
    writeFileSync(join(cwd, "..", "outside.txt"), "x");
    const nowhere = ["src/none.ts", "src/a.ts:101", "src", "../outside.txt", "", "see the code"];
    expect(marks([], nowhere)).toEqual(Array(6).fill("not_found"));
    // Read or not: a line that isn't there can't be what was read.
    const read = call({ toolKind: "file_read", path: "src/a.ts" });
    expect(marks([read], ["src/a.ts:100", "src/a.ts:101-120"])).toEqual(["opened", "not_found"]);
    rmSync(join(cwd, "..", "outside.txt"));
  });

  it("doesn't call a file missing where it can't look", () => {
    const look = citationLook("/home/somebody/on/another/computer", [
      call({ toolKind: "file_read", path: "/home/somebody/on/another/computer/src/a.ts" }),
    ]);
    expect([look("src/a.ts:900"), look("src/none.ts")]).toEqual(["opened", "not_opened"]);
  });

  it("knows a web page it fetched, not one it only found or made up", () => {
    const calls = [
      call({ toolKind: "web", url: "https://Example.com/docs/", ...output("# Docs") }),
      call({ toolKind: "web", query: "docs", ...output("https://example.com/found") }),
      call({ toolKind: "web", url: "https://example.com/failed", status: "failed" }),
      call({ toolKind: "mcp", server: "x", tool: "notes", input: { url: "https://x.example/" } }),
    ];
    expect(
      marks(calls, [
        "https://example.com/docs#part",
        "http://example.com/docs",
        "https://example.com/docs?page=2",
        "https://example.com/found",
        "https://example.com/failed",
        "https://x.example/",
      ]),
    ).toEqual(["opened", "opened", "not_opened", "not_opened", "not_opened", "not_opened"]);
  });

  it("doesn't take a CLI's word that a page was there", () => {
    // As the CLIs write them down: each says that the call was completed.
    const url = "https://github.com/nobody/nothing";
    const fetched = (text?: string) =>
      call({ toolKind: "web", toolName: "WebFetch", url, ...(text ? output(text) : {}) });
    const claude =
      "The server returned HTTP 404 Not Found.\n\nThe response body was not retrieved.";
    expect(marks([fetched(claude)], [url])).toEqual(["not_opened"]);
    // Codex's own tool says so of any address, and never what came back.
    expect(marks([fetched()], [url])).toEqual(["not_opened"]);
    expect(marks([fetched("# HTTP 404 explained\nThe server returned HTTP 404")], [url])).toEqual([
      "opened",
    ]);
  });

  it("knows a page it read in Agent Rishi's browser, by what the browser answered", () => {
    const browser = (tool: string, text: string, input: object = {}) =>
      call({ toolKind: "mcp", server: "agent-rishi", tool, input, ...output(text) });
    const go = (url: string, to = url, status = 200, input: object = { url }) =>
      browser(
        "browser_navigate",
        `Navigated to ${to} (HTTP ${status}).\nTabs:\n* t1 T - ${to}`,
        input,
      );
    const read = (url: string, title = "A page") =>
      browser("browser_snapshot", `Tab t1: ${title} - ${url}\n\n- heading "A page"`);
    const one = (calls: ToolCallItem[], ref: string) => marks(calls, [ref])[0];
    const url = "https://github.com/a/b";
    expect(one([go(url), read(url)], url)).toBe("opened");
    // Going there shows a title. Only a snapshot shows the page.
    expect(one([go(url)], url)).toBe("not_opened");
    // Antigravity CLI wraps what it calls.
    const wrapped = { Arguments: { url: "https://github.com/old" }, ToolName: "browser_navigate" };
    const moved = [go("https://github.com/old", url, 200, wrapped), read(url)];
    expect([one(moved, "https://github.com/old"), one(moved, url)]).toEqual(["opened", "opened"]);
    // A page that says it isn't there, until it is.
    expect(one([go(url, url, 404), read(url)], url)).toBe("not_opened");
    expect(one([go(url, url, 503), go(url), read(url)], url)).toBe("opened");
    // A page can't pass itself off as another by its title.
    const posing = read("https://evil.example/", `Paper - ${url}`);
    expect(one([posing], url)).toBe("not_opened");
    // Another server's tool of the same name is not Agent Rishi's browser.
    const foreign = { ...read(url), server: "other" } as ToolCallItem;
    expect(one([foreign], url)).toBe("not_opened");
  });

  it("knows a long page that the CLI put into a file, once the file was read", () => {
    const url = "https://github.com/a/b";
    const agent = { toolKind: "mcp", server: "agent-rishi" };
    const go = call({
      ...agent,
      tool: "browser_navigate",
      ...output(`Navigated to ${url} (HTTP 200).\nTabs:\n* t1 T - ${url}`),
    });
    // Antigravity CLI answers a long page so, and Claude Code in words of its own.
    const file = "C:\\Users\\Some One\\.gemini\\steps\\97\\output.txt";
    const kept = "file:///C:/Users/Some%20One/.gemini/steps/97/output.txt";
    const snapshot = (text: string) =>
      call({ ...agent, tool: "browser_snapshot", ...output(text) });
    const reads = (path: string, text = "Showing lines 400-992 of 992\n  - status") =>
      call({ toolKind: "file_read", path, ...output(text) });
    const click = call({ ...agent, tool: "browser_click", ...output("Clicked e5.") });
    const one = (...calls: ToolCallItem[]) => marks(calls, [url])[0];
    expect(one(go, snapshot(kept), reads(file))).toBe("opened");
    const said = `Error: result exceeds the limit. Output has been saved to ${file}.`;
    expect(one(go, snapshot(said), reads(file))).toBe("opened");
    // Claude Code looks through such a file rather than reading it whole.
    const greps = (text: string) => call({ toolKind: "search", path: file, ...output(text) });
    expect(one(go, snapshot(said), greps('423:  - link "x"'))).toBe("opened");
    expect(one(go, click, snapshot(said), greps(`1:Tab t1: T - ${url}\n9:  - x`))).toBe("opened");
    expect(one(go, snapshot(said), greps("No matches found"))).toBe("not_opened");
    // It was given the file, and never looked.
    expect(one(go, snapshot(kept))).toBe("not_opened");
    expect(one(go, snapshot(kept), reads("C:\\Users\\Some One\\other.txt"))).toBe("not_opened");
    expect(one(go, reads(file))).toBe("not_opened");
    expect(one(go, snapshot(kept), reads("output.txt"))).toBe("not_opened");
    // After a click it may be another page: the head of the file says which.
    expect(one(go, click, snapshot(kept), reads(file))).toBe("not_opened");
    const head = `Showing lines 1-300 of 992\nTab t1: T - ${url}\n\n- generic`;
    expect(one(go, click, snapshot(kept), reads(file, head))).toBe("opened");
  });
});

const findings = (over: object = {}) => ({ name: "findings", type: "evidence", ...over });
const role = (id: string, report: object[], over: object = {}) => ({
  kind: "role_template",
  version: 1,
  id,
  name: id,
  instructions: "Check the facts",
  model: { capability: "code-agent" },
  rights: ["read-repository"],
  report,
  ...over,
});

describe("a role file with an evidence field", () => {
  it("may set how much must have been opened, and only there", () => {
    const reads = (field: object) => RoleTemplateFile.safeParse(role("a", [field])).success;
    expect(reads(findings())).toBe(true);
    expect(reads(findings({ minOpened: 5, web: { min: 3, hosts: ["github.com"] } }))).toBe(true);
    expect(reads(findings({ web: { min: 1, hosts: ["https://github.com/"] } }))).toBe(false);
    expect(reads(findings({ minOpened: 0 }))).toBe(false);
    expect(reads(findings({ maxChars: 10 }))).toBe(false);
    expect(reads({ name: "a", type: "string", minOpened: 1 })).toBe(false);
    expect(reads({ name: "a", type: "string", web: { min: 1 } })).toBe(false);
  });
});

describe("what a role is told about web pages", () => {
  it("names Agent Rishi's browser to the roles that have it", () => {
    const told = (rights: string[]) =>
      citationRules(RoleTemplateFile.parse(role("a", [findings({ web: { min: 1 } })], { rights })));
    for (const right of ["use-web", "use-browser"]) {
      expect(told([right]).join()).toContain("browser_navigate and then browser_snapshot");
    }
    expect(told([]).join()).not.toContain("browser_navigate");
  });
});

describe("a team role that cites its evidence", () => {
  let project: Awaited<ReturnType<typeof teamProject>>;
  const step = (id: string, over: object = {}) => ({ kind: "role", id, role: id, ...over });
  const team = (steps: unknown[]) => ({ kind: "team", version: 1, id: "t", name: "Team", steps });
  const signOff = { kind: "owner_approval", id: "ok", title: "Decide" };
  beforeEach(async () => {
    project = await teamProject();
    project.write("scout", role("scout", [findings({ minOpened: 2 })]));
    project.write("critic", role("critic", [{ name: "verdict", type: "string" }]));
    project.write("t", team([step("scout"), signOff]));
  });
  afterEach(async () => {
    await new Promise((done) => setImmediate(done));
    await project.close();
  });

  const seen: Record<string, EvidenceMark> = {
    "a.ts:1": "opened",
    "b.ts:1": "opened",
    "c.ts:1": "not_opened",
    "none.ts": "not_found",
    "https://docs.github.com/x": "opened",
    "https://arxiv.org/abs/1": "opened",
    "https://github.com.evil.example/": "opened",
  };
  const cites = (refs: string[], start: RoleStart) => ({
    state: "finished" as const,
    provider: start.provider,
    report: { findings: refs.map((ref) => ({ claim: `Claim of ${ref}`, ref })) },
    look: (ref: string) => seen[ref] ?? ("not_opened" as const),
  });
  const run = (answers: string[][]) => {
    const { service, starts } = project.run((start, number) =>
      start.team.roleId === "critic"
        ? { state: "finished", provider: start.provider, report: { verdict: "fine" } }
        : cites(answers[Math.min(number, answers.length) - 1] ?? [], start),
    );
    const { id } = service.create(project.projectId, "t", "Look");
    return { service, starts, run: () => service.get(id) };
  };

  it("is told how to cite and what will be checked", async () => {
    const { run: now, starts } = run([["a.ts:1", "b.ts:1"]]);
    await expect.poll(() => now().status, wait).toBe("awaiting_approval");
    expect(starts[0]?.prompt).toContain("src/a.ts:10-20");
    expect(starts[0]?.prompt).toContain("at least 2 places");
    // The mark is Agent Rishi's to give, so the role isn't asked for one.
    expect(starts[0]?.prompt).not.toContain('"mark"');
  });

  it("has each citation marked, for the next role and the owner", async () => {
    project.write("t", team([step("scout"), step("critic", { inputs: ["scout"] }), signOff]));
    const { run: now, starts } = run([["a.ts:1", "b.ts:1", "c.ts:1"]]);
    await expect.poll(() => now().status, wait).toBe("awaiting_approval");
    expect(now().reports[0]?.fields.findings).toEqual([
      { claim: "Claim of a.ts:1", ref: "a.ts:1", mark: "opened" },
      { claim: "Claim of b.ts:1", ref: "b.ts:1", mark: "opened" },
      { claim: "Claim of c.ts:1", ref: "c.ts:1", mark: "not_opened" },
    ]);
    expect(starts[1]?.prompt).toContain('"ref":"c.ts:1","mark":"not_opened"');
    const card = project.server.services.inbox.get(teamApprovalInboxId(now().id)).body;
    expect(card).toContain("findings: 3 citations, 2 opened");
    expect(card).toContain("- [not opened] Claim of c.ts:1 (c.ts:1)");
    expect(card).not.toContain("[object Object]");
  });

  it("can't mark its own: a mark copied from another report is replaced by the right one", async () => {
    project.write("scout", role("scout", [findings()]));
    const given = [{ claim: "C", ref: "c.ts:1", mark: "opened" }];
    const { service, starts } = project.run(({ provider }) => ({
      state: "finished",
      provider,
      report: { findings: given },
      look: () => "not_opened",
    }));
    const { id } = service.create(project.projectId, "t", "Look");
    await expect
      .poll(() => service.get(id).reports[0]?.fields.findings, wait)
      .toEqual([{ claim: "C", ref: "c.ts:1", mark: "not_opened" }]);
    expect(starts[0]?.prompt).toContain("Leave marks out");
  });

  it("is asked again when it opened too little, and told which weren't", async () => {
    const { run: now, starts } = run([
      ["a.ts:1", "c.ts:1"],
      ["a.ts:1", "b.ts:1"],
    ]);
    await expect.poll(() => now().status, wait).toBe("awaiting_approval");
    expect(starts).toHaveLength(2);
    expect(starts[1]?.prompt).toContain("opened 1 of the places findings cites, and 2 are needed");
    expect(starts[1]?.prompt).toContain("not opened: c.ts:1");
  });

  it("doesn't get further by citing one place twice", async () => {
    const { run: now, starts } = run([["a.ts:1", "a.ts:1", "a.ts:1"]]);
    await expect.poll(() => now().status, wait).toBe("queued");
    expect(starts).toHaveLength(3);
    expect(now()).toMatchObject({ reason: "evidence_not_opened", reports: [] });
  });

  it("isn't believed about a place that doesn't exist, whatever else it opened", async () => {
    const { run: now, starts } = run([
      ["a.ts:1", "b.ts:1", "none.ts"],
      ["a.ts:1", "b.ts:1"],
    ]);
    await expect.poll(() => now().status, wait).toBe("awaiting_approval");
    expect(starts[1]?.prompt).toContain("not in the project: none.ts");
  });

  it("can be made to open outside sources of each kind", async () => {
    const web = { min: 2, hosts: ["github.com", "arxiv.org"] };
    project.write("scout", role("scout", [findings({ web })]));
    const { run: now, starts } = run([
      // Two pages, and the first isn't GitHub's, whatever its name begins with.
      ["a.ts:1", "https://github.com.evil.example/", "https://arxiv.org/abs/1"],
      ["https://docs.github.com/x", "https://arxiv.org/abs/1"],
    ]);
    await expect.poll(() => now().status, wait).toBe("awaiting_approval");
    expect(starts[0]?.prompt).toContain("at least 2 web pages");
    // It has no right to Agent Rishi's browser, so it isn't sent there.
    expect(starts[0]?.prompt).not.toContain("browser_snapshot");
    expect(starts).toHaveLength(2);
    expect(starts[1]?.prompt).toContain("none is from github.com");
  });

  it("holds for validators too, each by itself", async () => {
    const step = { kind: "parallel_validate", id: "v", role: "scout", families: ["a", "b"] };
    project.write("t", team([step]));
    const models = ["model-a", "model-b"].map((id) => ({ id, label: id, efforts: [] }));
    const { service, starts } = project.run(
      (start, number) => cites(["a.ts:1", number === 1 ? "c.ts:1" : "b.ts:1"], start),
      { codex: models },
    );
    const { id } = service.create(project.projectId, "t", "Look");
    await expect.poll(() => service.get(id).status, wait).toBe("completed");
    expect(starts.map((s) => s.model)).toEqual(["model-a", "model-b", "model-a"]);
    expect(starts[2]?.prompt).toContain("not accepted");
  });

  it("is looked up in the session's own transcript, its subagents' included", () => {
    const { db, store, sessionRepo, sessions } = project.server.services;
    const cwd = mkdtempSync(join(tmpdir(), "agent-rishi-seen-"));
    for (const name of ["a.ts", "b.ts", "c.ts"]) writeFileSync(join(cwd, name), "x\ny");
    const session = { ...sampleSession, id: "s-seen", projectId: "p", cwd };
    store.append([
      { type: "session.created", sessionId: session.id, payload: { session } },
    ] as never);
    const t = { threadId: "root", turnId: "turn" };
    const read = (id: string, path: string, over = {}) => ({
      type: "item.completed",
      ...t,
      ...over,
      item: call({ id, toolKind: "file_read", path }),
    });
    const answer = { id: "z", kind: "assistant_message", status: "completed", text: '{"a":1}' };
    const events = [
      { type: "thread.started", thread: { id: "root" } },
      { type: "thread.started", thread: { id: "child", parentThreadId: "root" } },
      { type: "turn.started", ...t },
      read("1", join(cwd, "a.ts")),
      read("2", join(cwd, "b.ts"), { threadId: "child", turnId: "child-turn" }),
      { type: "item.completed", ...t, item: answer },
      { type: "turn.completed", ...t },
    ] as AgentEvent[];
    store.append(
      events.map((payload) => ({
        type: `agent.${payload.type}`,
        sessionId: session.id,
        payload,
      })) as never,
    );
    const answered = new SessionPlanningModels({
      db,
      repo: sessionRepo,
      sessions,
      runner: { providers: () => [] },
    } as never).observe(session.id);
    if (answered.state !== "finished" || !answered.look) throw new Error("nothing to look with");
    expect(["a.ts:1", "b.ts:2", "c.ts", "d.ts"].map(answered.look)).toEqual([
      "opened",
      "opened",
      "not_opened",
      "not_found",
    ]);
    rmSync(cwd, { recursive: true, force: true });
  });
});

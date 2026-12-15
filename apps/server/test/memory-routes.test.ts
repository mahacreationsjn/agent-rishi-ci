import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MemoryEntry, Role, type SettingsPatch } from "@agent-rishi/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { type Harness, startHarness } from "./support/harness";

/** The memory page's API, over a real server (DESIGN §8.5). */

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h?.close();
});

const list = async (projectId?: string) =>
  z
    .array(MemoryEntry)
    .parse((await h.api("GET", `/memories${projectId ? `?projectId=${projectId}` : ""}`)).body);
const texts = async (projectId?: string) => (await list(projectId)).map((m) => m.text);
const at = (id: string) => `/memories/${encodeURIComponent(id)}`;

it("saves, shows, changes and erases what the user asks to remember", async () => {
  expect(await list()).toEqual([]);
  const all = await h.api("POST", "/memories", { text: " Answer in Telugu " });
  expect(all.status).toBe(201);
  expect(all.body).toMatchObject({
    text: "Answer in Telugu",
    projectId: null,
    projectName: null,
    from: "user",
    keptOut: false,
  });
  const one = await h.api("POST", "/memories", {
    text: "Prices are in rupees",
    projectId: h.projectId,
  });
  const { name } = h.server.services.projects.get(h.projectId);
  expect(one.body).toMatchObject({ projectId: h.projectId, projectName: name });
  expect(await texts()).toEqual(["Answer in Telugu", "Prices are in rupees"]);
  expect(await texts(h.projectId)).toEqual(["Prices are in rupees"]);

  const { id } = MemoryEntry.parse(all.body);
  const changed = await h.api("PATCH", at(id), { text: "Answer in English" });
  expect(changed.body).toMatchObject({ id, text: "Answer in English" });
  expect((await h.api("DELETE", at(id))).status).toBe(204);
  expect(await texts()).toEqual(["Prices are in rupees"]);
  expect((await h.api("DELETE", at(id))).status).toBe(404);
});

it("refuses a secret, an unknown project, and text that is already there", async () => {
  const key = `sk-ant-api03-${"a1B2".repeat(12)}`;
  const { id } = MemoryEntry.parse((await h.api("POST", "/memories", { text: "Use tabs" })).body);
  const other = MemoryEntry.parse(
    (await h.api("POST", "/memories", { text: "Use semicolons" })).body,
  );
  expect((await h.api("POST", "/memories", { text: `My key is ${key}` })).status).toBe(400);
  expect((await h.api("PATCH", at(id), { text: `My key is ${key}` })).status).toBe(400);
  expect((await h.api("PATCH", at(id), { text: "use semicolons" })).status).toBe(409);
  expect((await h.api("POST", "/memories", { text: "x y z", projectId: "nope" })).status).toBe(404);
  expect((await h.api("GET", "/memories?projectId=nope")).status).toBe(404);
  expect(await texts()).toEqual(expect.arrayContaining(["Use tabs", "Use semicolons"]));
  for (const m of [id, other.id]) await h.api("DELETE", at(m));
});

it("shows a project's notes, keeps one out and takes it back, but changes them only at their source", async () => {
  const file = join(h.server.services.projects.get(h.projectId).path, ".agent-rishi/notes.md");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "- Deploys run from the laptop\n");
  const note = async () => (await list(h.projectId)).find((m) => m.from === "notes");
  const { id, keptOut } = (await note()) ?? { id: "" };
  expect(keptOut).toBe(false);
  expect(await texts()).not.toContain("Deploys run from the laptop");

  expect((await h.api("PATCH", at(id), { text: "Deploys run from CI" })).status).toBe(409);
  expect((await h.api("DELETE", at(id))).status).toBe(204);
  expect(await note()).toMatchObject({ id, keptOut: true });
  expect((await h.api("POST", `${at(id)}/restore`)).body).toMatchObject({ id, keptOut: false });
  expect(await note()).toMatchObject({ id, keptOut: false });
});

it("gives the models nothing while the memory is off, and everything again once it is on", async () => {
  const set = (inConversations: boolean) =>
    h.api("PATCH", "/settings", { memory: { inConversations } } as SettingsPatch);
  const call = (name: string, args: unknown) =>
    h.server.services.tools.call(name, args, {
      role: Role.parse("orchestrator"),
      sessionId: "x",
      projectId: null,
      caller: "ui",
      signal: new AbortController().signal,
    });
  await set(false);
  for (const [name, args] of [
    ["remember", { text: "Something new" }],
    ["recall_memory", {}],
  ] as const) {
    const refused = await call(name, args);
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("Settings");
  }
  // The page still works: what is there can be read and erased while it is off.
  expect(await texts()).toEqual(["Prices are in rupees"]);
  await set(true);
  expect((await call("recall_memory", {})).text).toContain("rupees");
});

it("shows what an agent learned until the user approves or dismisses it", async () => {
  await h.api("PATCH", "/settings", { memory: { inAgentWork: true } } as SettingsPatch);
  const started = await h.api("POST", "/sessions", {
    projectId: h.projectId,
    provider: "fake",
    purpose: "Learn something",
    input: { text: "hello" },
  });
  const { sessionId } = z.object({ sessionId: z.string() }).parse(started.body);
  const finish = (learned: string[]) =>
    h.server.services.tools.call(
      "finish",
      { outcome: "success", summary: "Done", learned },
      {
        role: Role.parse("agent"),
        sessionId,
        projectId: h.projectId,
        caller: "mcp",
        signal: new AbortController().signal,
      },
    );
  const done = await finish(["The build needs Java", "The tests need port 4000"]);
  expect(done.text).toContain("2 new of 2");
  expect(h.server.services.sessionRepo.get(sessionId).result).not.toHaveProperty("learned");

  const waiting = async () => (await list()).filter((m) => m.waiting);
  const [java, port] = await waiting();
  expect(java).toMatchObject({ text: "The build needs Java", from: "agent" });
  const approved = await h.api("POST", `${at(java?.id ?? "")}/approve`);
  expect(approved.body).toMatchObject({ from: "agent", waiting: false });
  expect((await h.api("POST", `${at(java?.id ?? "")}/approve`)).status).toBe(409);
  expect((await h.api("DELETE", at(port?.id ?? ""))).status).toBe(204);
  expect(await waiting()).toEqual([]);
  expect(await texts(h.projectId)).toContain("The build needs Java");
  expect(await texts(h.projectId)).not.toContain("The tests need port 4000");
  expect((await finish(["The tests need port 4000"])).text).toContain("0 new of 1");
});

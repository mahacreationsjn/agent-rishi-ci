import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerStream } from "@agent-rishi/contracts";
import type { Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserManager, createBrowserCommandHandlers, normalizeUrl } from "../src/browser";
import { copiesToUpload } from "../src/browser/handlers";
import { BrowserLogs } from "../src/browser/logs";
import { MAX_TABS } from "../src/browser/tab-state";
import { runningIn } from "../src/ports";
import type { ProcessRow } from "../src/process/inside";

// What a page or an agent could do to the runner's Chromium, which runs outside the agents'
// sandbox and permission rules. Stand-ins for Playwright's objects: no browser is launched.

class FakePage extends EventEmitter {
  closed = false;
  at = "about:blank";
  title: () => Promise<string> = async () => "Title";
  url = () => this.at;
  isClosed = () => this.closed;
  mainFrame = () => "main";
  bringToFront = async () => {};
  goto = async (url: string) => {
    this.at = url;
    this.emit("framenavigated", "main");
    return null;
  };
  close = async () => {
    this.closed = true;
    this.emit("close");
  };
}
class FakeContext extends EventEmitter {
  readonly made: FakePage[] = [];
  closed = false;
  pages = () => [];
  setDefaultTimeout() {}
  setDefaultNavigationTimeout() {}
  newPage = async () => this.popup();
  newCDPSession = async () => Object.assign(new EventEmitter(), { send: async () => ({}) });
  close = async () => {
    this.closed = true;
  };
  popup() {
    const page = new FakePage();
    this.made.push(page);
    this.emit("page", page);
    return page;
  }
}

describe("the runner's browser", () => {
  let contexts: FakeContext[];
  let options: unknown[];
  let launched: () => void;
  let stream: RunnerStream[];
  let manager: BrowserManager;

  beforeEach(() => {
    [contexts, options, stream] = [[], [], []];
    const ready = new Promise<void>((resolve) => {
      launched = resolve;
    });
    const browser = Object.assign(new EventEmitter(), {
      isConnected: () => true,
      close: async () => {},
      newContext: async (given: unknown) => {
        options.push(given);
        contexts.push(new FakeContext());
        return contexts.at(-1);
      },
    });
    manager = new BrowserManager({
      stream: (item) => stream.push(item),
      launch: async () => {
        await ready;
        return { browser, pid: null, channel: "test" } as never;
      },
    });
  });
  afterEach(() => vi.useRealTimers());

  it("opens web pages, never files of the user or the browser's own pages", async () => {
    for (const url of [
      "file:///home/me/.agent-rishi/install-token",
      "FILE://c:/x",
      "about:version",
    ]) {
      expect(() => normalizeUrl(url), url).toThrow(/open files|not allowed/);
    }
    expect(normalizeUrl("data:text/plain,hi")).toBe("data:text/plain,hi");
    launched();
    const session = await manager.open("s1");
    await expect(session.navigate("file:///etc/passwd")).rejects.toThrow(/open files/);
    await expect(session.openTab("file:///etc/passwd")).rejects.toThrow(/open files/);
    await manager.shutdown();
  });

  it("closes a session's browser that was still opening when the session stopped", async () => {
    const handlers = createBrowserCommandHandlers({ manager });
    const opening = manager.open("s1").catch(() => undefined);
    const stopped = handlers.closeSession("s1");
    launched();
    await Promise.all([opening, stopped]);
    expect(manager.has("s1")).toBe(false);
    expect(contexts.map((c) => c.closed)).toEqual([true]);
    await manager.shutdown();
  });

  it("takes no downloads, and a bounded number of the windows a page opens", async () => {
    launched();
    const session = await manager.open("s1");
    expect(options[0]).toMatchObject({ acceptDownloads: false });
    const context = contexts[0] as FakeContext;
    for (let i = 0; i < MAX_TABS + 10; i++) context.popup();
    expect(session.listTabs()).toHaveLength(MAX_TABS);
    expect(context.made.filter((p) => !p.closed)).toHaveLength(MAX_TABS);
    await expect(session.openTab()).rejects.toThrow(/close one first/);
    await manager.shutdown();
  });

  it("says where a tab is before the new page answers, without the last site's title", async () => {
    launched();
    const session = await manager.open("s1", "https://bank.example/");
    const page = contexts[0]?.made[0] as FakePage;
    await vi.waitFor(() => expect(session.listTabs()[0]?.title).toBe("Title"));
    page.title = () => new Promise(() => {});
    page.at = "https://evil.example/";
    page.emit("framenavigated", "main");
    const tabs = stream.filter((i) => i.kind === "browser.tabs").at(-1);
    expect(tabs).toMatchObject({ tabs: [{ url: "https://evil.example/", title: "" }] });
    await manager.shutdown();
  });

  it("keeps only the start of what a page puts into its logs", () => {
    const logs = new BrowserLogs();
    const page = new EventEmitter();
    logs.attach(page as unknown as Page, "t1");
    const long = "x".repeat(100_000);
    page.emit("console", {
      type: () => "log",
      text: () => "hi",
      location: () => ({ url: long, lineNumber: 1 }),
    });
    page.emit("request", {
      method: () => long,
      url: () => long,
      resourceType: () => "fetch",
    });
    const kept = JSON.stringify([logs.consoleEntries(), logs.networkEntries()]);
    expect(kept.length).toBeLessThan(15_000);
  });
});

describe("files a workspace's agent uploads", () => {
  let dir: string;
  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-rishi-uploads-")));
    for (const name of ["home", "work", "other"]) mkdirSync(join(dir, name));
    writeFileSync(join(dir, "work", "report.txt"), "checked");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("are copies, so a later change isn't uploaded", async () => {
    const file = join(dir, "work", "report.txt");
    const [copy] = await copiesToUpload(join(dir, "work"), [file], join(dir, "home"));
    writeFileSync(file, "changed");
    expect(readFileSync(copy as string, "utf8")).toBe("checked");
    expect(copy).toMatch(/report\.txt$/);
  });

  it("are refused outside the workspace, and without a folder for the copies", async () => {
    writeFileSync(join(dir, "other", "key"), "secret");
    const outside = [join(dir, "other", "key")];
    await expect(copiesToUpload(join(dir, "work"), outside, join(dir, "home"))).rejects.toThrow();
    await expect(copiesToUpload(join(dir, "work"), [], undefined)).rejects.toThrow(/no folder/);
  });
});

describe("the dev servers of one session", () => {
  const row = (pid: number, ppid: number, commandLine: string, cwd?: string) =>
    ({ pid, ppid, exe: null, commandLine, cwd }) as unknown as ProcessRow;

  it("are those that run in its folder, and what they started", () => {
    const rows = [
      row(1, 0, "runner"),
      row(10, 1, "node server.js", "/w/a"),
      row(11, 10, "worker"),
      row(20, 1, "node server.js", "/w/b"),
      row(30, 1, "node /w/a/node_modules/vite/bin/vite.js"),
    ];
    expect([...runningIn("/w/a", rows, false)].sort()).toEqual([10, 11, 30]);
  });
});

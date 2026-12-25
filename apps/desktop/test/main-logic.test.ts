import { join, resolve } from "node:path";
import type { DesktopUpdateState } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { DEFAULT_PORT, parseLaunchArgs } from "../src/main/args";
import { launchUrl } from "../src/main/connection";
import { appMenuTemplate } from "../src/main/menu";
import { allowPermission, externalUrl, isServerUrl, redactToken } from "../src/main/security";
import { homeFiles, mayReconnect, type PlanDeps, planServer } from "../src/main/server-plan";
import { trayView } from "../src/main/tray-view";
import { DEFAULT_SIZE, restoreBounds } from "../src/main/window-state";

const idle: DesktopUpdateState = {
  phase: "idle",
  current: "0.1.1",
  latest: null,
  checkedAt: null,
  percent: null,
  error: null,
  unsupported: null,
};

describe("launch arguments", () => {
  it("reads only the edition's link from launch or second-instance arguments", () => {
    const solo = "agent-rishi-solo://inbox";
    const parse = (link: string) =>
      parseLaunchArgs([link], {}, "/Users/me", ".agent-rishi-solo", "agent-rishi-solo");
    expect(parse(solo).deepLink).toBe(solo);
    expect(parse("agent-rishi-enterprise://inbox").deepLink).toBeNull();
    expect(parse("agent-rishi://inbox").deepLink).toBeNull();
  });

  it("defaults edition data to its own home and permits an explicit home", () => {
    expect(parseLaunchArgs([], {}, "/Users/me", ".agent-rishi-solo").home).toBe(
      join("/Users/me", ".agent-rishi-solo"),
    );
    expect(
      parseLaunchArgs(["--home", "/data/work"], {}, "/Users/me", ".agent-rishi-solo").home,
    ).toBe(resolve("/data/work"));
  });

  it("defaults to the shared ~/.agent-rishi home and no deep link", () => {
    const args = parseLaunchArgs(["."], {}, "/Users/me");
    expect(args).toEqual({
      home: join("/Users/me", ".agent-rishi"),
      port: null,
      hidden: false,
      fake: false,
      deepLink: null,
    });
  });

  it("reads --home, --port, --hidden, --fake and a agent-rishi:// link among Chromium switches", () => {
    const args = parseLaunchArgs(
      [
        "--allow-file-access",
        "--home=/tmp/h",
        "--port",
        "0",
        "--hidden",
        "--fake",
        "agent-rishi://inbox",
      ],
      {},
    );
    expect(args).toMatchObject({
      home: resolve("/tmp/h"),
      port: 0,
      hidden: true,
      fake: true,
      deepLink: "agent-rishi://inbox",
    });
  });

  it("honours AGENT_RISHI_HOME and ignores a bad port", () => {
    const args = parseLaunchArgs(["--port", "99999"], { AGENT_RISHI_HOME: "/data/cd" });
    expect(args.home).toBe(resolve("/data/cd"));
    expect(args.port).toBeNull();
    expect(DEFAULT_PORT).toBe(4317);
  });
});

describe("attach or start (§17)", () => {
  const lock = { pid: 42, port: 4317, version: "0.1.1", startedAt: "2026-11-08T10:00:00.000Z" };
  const token = "t".repeat(64);
  const deps = (over: Partial<PlanDeps> = {}): PlanDeps => ({
    readLock: () => lock,
    isAlive: () => true,
    token: () => token,
    answer: async () => "proved",
    ...over,
  });

  it("attaches to a live, answering server for the same home", async () => {
    expect(await planServer("/h", deps())).toEqual({ kind: "attach", lock, token });
  });

  it("starts its own when the lock is missing, stale, dead or not answering", async () => {
    expect(await planServer("/h", deps({ readLock: () => null }))).toEqual({ kind: "start" });
    expect(await planServer("/h", deps({ readLock: () => ({ pid: "x" }) }))).toEqual({
      kind: "start",
    });
    expect(await planServer("/h", deps({ isAlive: () => false }))).toEqual({ kind: "start" });
    expect(await planServer("/h", deps({ token: () => null }))).toEqual({ kind: "start" });
    expect(await planServer("/h", deps({ answer: async () => "gone" }))).toEqual({
      kind: "start",
    });
  });

  it("neither attaches to nor starts beside something it can't tell", async () => {
    for (const [answer, why] of [
      ["unproven", /can't prove/],
      ["silent", /doesn't answer/],
    ] as const) {
      const plan = await planServer("/h", deps({ answer: async () => answer }));
      expect(plan).toEqual({ kind: "blocked", why: expect.stringMatching(why) });
    }
  });

  it("lets Retry connect again only when the server is gone or answers", async () => {
    expect(await mayReconnect("/h", deps({ readLock: () => null }))).toBe(true);
    expect(await mayReconnect("/h", deps({ isAlive: () => false }))).toBe(true);
    expect(await mayReconnect("/h", deps())).toBe(true);
    // Still running but not answering: never start a second server beside it.
    expect(await mayReconnect("/h", deps({ answer: async () => "silent" }))).toBe(false);
    // Something else has its port by now.
    expect(await mayReconnect("/h", deps({ answer: async () => "unproven" }))).toBe(true);
  });

  it("reads the lock where the server writes it and builds the window URL", () => {
    expect(homeFiles("/h").serverLock).toBe(join("/h", "server.json"));
    expect(homeFiles("/h").desktop).toBe(join("/h", "desktop"));
    expect(launchUrl({ url: "http://127.0.0.1:4317", token: "t0k" }, "/sessions/s1")).toBe(
      "http://127.0.0.1:4317/sessions/s1?token=t0k",
    );
  });
});

describe("window security", () => {
  const origin = "http://127.0.0.1:4317";

  it("keeps navigation on the server origin", () => {
    expect(isServerUrl(`${origin}/inbox`, origin)).toBe(true);
    expect(isServerUrl("http://127.0.0.1:4318/", origin)).toBe(false);
    expect(isServerUrl("http://localhost:4317/", origin)).toBe(false);
    expect(isServerUrl("not a url", origin)).toBe(false);
  });

  it("hands only web and mail links to the OS", () => {
    expect(externalUrl("https://github.com/x")).toBe("https://github.com/x");
    expect(externalUrl("mailto:a@b.c")).toBe("mailto:a@b.c");
    for (const bad of [
      "file:///C:/Windows/system32/calc.exe",
      "javascript:alert(1)",
      "ms-settings:",
      "x",
    ]) {
      expect(externalUrl(bad), bad).toBeNull();
    }
  });

  it("grants the microphone and notifications to the server's pages only", () => {
    expect(allowPermission("notifications", `${origin}/`, origin)).toBe(true);
    expect(allowPermission("media", `${origin}/`, origin, ["audio"])).toBe(true);
    expect(allowPermission("media", `${origin}/`, origin, ["video"])).toBe(false);
    expect(allowPermission("media", `${origin}/`, origin, [])).toBe(false);
    expect(allowPermission("geolocation", `${origin}/`, origin)).toBe(false);
    expect(allowPermission("notifications", "https://evil.test/", origin)).toBe(false);
  });
});

describe("window bounds", () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1040 };

  it("restores saved bounds that are still on a display", () => {
    const saved = { x: 100, y: 80, width: 1200, height: 800, maximized: true };
    expect(restoreBounds(saved, [primary])).toEqual(saved);
  });

  it("falls back to the default size when the monitor is gone, fitted to the display", () => {
    const off = { x: 4000, y: 80, width: 1200, height: 800, maximized: false };
    expect(restoreBounds(off, [primary])).toEqual({ ...DEFAULT_SIZE, maximized: false });
    const small = { x: 0, y: 0, width: 1280, height: 700 };
    expect(restoreBounds(null, [small])).toEqual({ width: 1280, height: 700, maximized: false });
  });
});

describe("tray", () => {
  it("shows running and waiting counts and badges what waits on the user", () => {
    const view = trayView({
      activity: { running: 2, waiting: 1, inbox: 3 },
      connected: true,
      update: idle,
      autoUpdate: false,
    });
    expect(view.lines).toEqual(["2 agents running", "1 waiting on you", "3 items in the inbox"]);
    expect(view.tooltip).toBe("Agent Rishi (2 running, 1 waiting)");
    expect(view.badge).toBe(3);
    expect(view.update).toBeNull();
  });

  it("says when nothing runs and when the server is unreachable", () => {
    const quiet = trayView({
      activity: { running: 0, waiting: 0, inbox: 0 },
      connected: true,
      update: idle,
      autoUpdate: false,
    });
    expect(quiet.lines).toEqual(["No agents running"]);
    expect(quiet.tooltip).toBe("Agent Rishi (idle)");
    const down = trayView({ activity: null, connected: false, update: idle, autoUpdate: false });
    expect(down.lines).toEqual(["Not connected to the Agent Rishi server"]);
    expect(down.badge).toBe(0);
  });

  it("offers the next update step", () => {
    const at = (phase: DesktopUpdateState["phase"], auto = false, percent: number | null = null) =>
      trayView({
        activity: null,
        connected: true,
        update: { ...idle, phase, latest: "0.2.0", percent },
        autoUpdate: auto,
      }).update;
    expect(at("available")).toEqual({ label: "Download Agent Rishi 0.2.0", command: "download" });
    expect(at("available", true)).toBeNull();
    expect(at("downloading", false, 41.7)).toEqual({
      label: "Downloading Agent Rishi 0.2.0 (41%)",
      command: null,
    });
    expect(at("downloaded")).toEqual({ label: "Restart to update to 0.2.0", command: "install" });
  });
});

describe("app menu", () => {
  const noop = () => {};
  const actions = {
    openSettings: noop,
    openInbox: noop,
    checkForUpdates: noop,
    openDocs: noop,
    openLogs: noop,
    exportDiagnostics: noop,
    retryLoading: noop,
    quit: noop,
    quitAndStopAgents: noop,
    zoom: noop,
  };

  it("has the standard edit, view and window menus on every OS", () => {
    for (const platform of ["win32", "darwin", "linux"] as const) {
      const menu = appMenuTemplate(platform, actions);
      expect(menu.some((m) => m.role === "editMenu")).toBe(true);
      expect(menu.some((m) => m.role === "windowMenu")).toBe(true);
      expect(menu.some((m) => m.label === "View")).toBe(true);
    }
  });

  it("offers Quit and Stop Agents right after Quit on every OS", () => {
    for (const platform of ["win32", "darwin", "linux"] as const) {
      const items = appMenuTemplate(platform, actions).flatMap((m) =>
        Array.isArray(m.submenu) ? m.submenu.map((i) => i.label ?? i.role ?? "") : [],
      );
      const quit = items.indexOf(platform === "darwin" ? "Quit Agent Rishi" : "Quit");
      expect(quit).toBeGreaterThanOrEqual(0);
      expect(items[quit + 1]).toBe("Quit and Stop Agents...");
    }
  });

  it("puts About, Settings and Quit in the app menu on macOS only", () => {
    expect(appMenuTemplate("darwin", actions)[0]?.label).toBe("Agent Rishi");
    expect(appMenuTemplate("win32", actions)[0]?.label).toBe("File");
  });
});

describe("redactToken", () => {
  it("hides the install token in a failed launch-URL load", () => {
    const error =
      "Error: ERR_FAILED (-2) loading 'http://127.0.0.1:48253/?token=e7eaecd47bde&next=/inbox'";
    expect(redactToken(error)).toBe(
      "Error: ERR_FAILED (-2) loading 'http://127.0.0.1:48253/?token=[redacted]&next=/inbox'",
    );
    expect(redactToken("no token here")).toBe("no token here");
  });
});

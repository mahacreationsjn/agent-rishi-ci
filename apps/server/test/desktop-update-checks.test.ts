import type { DesktopUpdateState } from "@agent-rishi/contracts";
import { afterEach, expect, it, vi } from "vitest";
import type { ServicesOptions } from "../src/services/container";
import { createUpdates } from "../src/services/container-defaults";

const REPO = "example/agent-rishi-solo-releases";

afterEach(() => vi.unstubAllEnvs());

/** The app as it is installed: its updater finds 0.2.0 when it is asked to look. */
function installedApp(repository?: string, fetch?: typeof globalThis.fetch) {
  const commands: string[] = [];
  let state: DesktopUpdateState = {
    phase: "idle",
    current: "0.1.0",
    latest: null,
    checkedAt: null,
    percent: null,
    error: null,
    unsupported: null,
  };
  const updates = createUpdates({
    settings: { get: () => ({ updates: { mode: "notify" } }) },
    paths: { home: "unused" },
    updates: { fetch },
    selfUpdate: {
      source: "desktop",
      restartCommand: "open it again",
      launcherVersion: "0.1.0",
      releaseRepository: repository,
      desktop: {
        state: () => state,
        onChange: () => () => {},
        run: async (command: string) => {
          commands.push(command);
          state = { ...state, phase: "available", latest: "99.0.0", checkedAt: "2026-12-29" };
        },
      },
    },
  } as unknown as Parameters<typeof createUpdates>[0] & ServicesOptions);
  return { updates, commands };
}

it("the installed desktop app looks for new versions without being told to", async () => {
  vi.stubEnv("AGENT_RISHI_UPDATE_CHECK", undefined);
  const { updates, commands } = installedApp();
  const status = await updates.status({ refresh: true });
  expect(commands).toEqual(["check"]);
  expect(status).toMatchObject({ enabled: true, updateAvailable: true, latest: "99.0.0" });
});

it("AGENT_RISHI_UPDATE_CHECK=0 keeps the desktop app from asking", async () => {
  vi.stubEnv("AGENT_RISHI_UPDATE_CHECK", "0");
  const { updates, commands } = installedApp();
  expect((await updates.status({ refresh: true })).enabled).toBe(false);
  expect(commands).toEqual([]);
});

it("an edition's release notes and download page come from its own repository", async () => {
  vi.stubEnv("AGENT_RISHI_UPDATE_CHECK", undefined);
  vi.stubEnv("AGENT_RISHI_RELEASE_NOTES_URL", undefined);
  const asked: string[] = [];
  const { updates } = installedApp(REPO, (async (url: string) => {
    asked.push(String(url));
    return new Response("{}", { status: 404 });
  }) as unknown as typeof globalThis.fetch);
  const notes = await updates.notes("0.2.0");
  expect(asked[0]).toBe(`https://api.github.com/repos/${REPO}/releases/tags/v0.2.0`);
  expect(notes.url).toBe(`https://github.com/${REPO}/releases/tag/v0.2.0`);
  expect(updates.snapshot().command).toBe(`https://github.com/${REPO}/releases/latest`);
});

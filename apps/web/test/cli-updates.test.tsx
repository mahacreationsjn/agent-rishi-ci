import type { CliUpdateEntry } from "@agent-rishi/contracts";
import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ProviderCliUpdateInfo } from "@/components/settings/cli-updates";
import { renderWithClient } from "./utils";

function makeEntry(overrides: Partial<CliUpdateEntry> = {}): CliUpdateEntry {
  return {
    providerId: "codex",
    displayName: "Codex",
    installed: true,
    currentVersion: "0.160.0",
    latestVersion: "0.162.0",
    updateAvailable: true,
    executablePath: "/home/user/.npm-global/bin/codex",
    ownership: "user",
    ownershipReason: "Installed via npm (@openai/codex)",
    updateCommand: "npm install -g @openai/codex@latest",
    canAutoUpdate: true,
    canCheckLatest: true,
    canRollback: true,
    state: "idle",
    lastCheckedAt: "2026-12-31T09:00:00.000Z",
    lastUpdatedAt: null,
    verificationPending: false,
    lastResult: null,
    error: null,
    skippedVersions: [],
    remoteVersions: [],
    ...overrides,
  };
}

describe("ProviderCliUpdateInfo", () => {
  it("shows installed and latest versions with Update now button for user-owned CLI", () => {
    const onUpdate = vi.fn();
    renderWithClient(
      <ProviderCliUpdateInfo entry={makeEntry()} onUpdate={onUpdate} updating={false} />,
    );
    expect(screen.getByText(/0\.160\.0 -> 0\.162\.0/)).toBeTruthy();
    const button = screen.getByTestId("cli-update-now-codex") as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    button.click();
    expect(onUpdate).toHaveBeenCalledWith("codex");
  });

  it("shows manual command, unverified notice, skipped versions, and remote versions", () => {
    renderWithClient(
      <ProviderCliUpdateInfo
        entry={makeEntry({
          ownership: "system",
          ownershipReason: "Managed by Homebrew",
          updateCommand: "brew upgrade codex",
          canAutoUpdate: false,
          verificationPending: true,
          skippedVersions: ["0.161.0"],
          remoteVersions: [
            { targetId: "wsl-1", targetName: "Ubuntu WSL", kind: "wsl", version: "0.159.0" },
          ],
        })}
        onUpdate={vi.fn()}
        updating={false}
      />,
    );
    expect(screen.queryByTestId("cli-update-now-codex")).toBeNull();
    expect(screen.getByText(/Managed by Homebrew/)).toBeTruthy();
    expect(screen.getByText("brew upgrade codex")).toBeTruthy();
    expect(screen.getByText(/Verification pending/)).toBeTruthy();
    expect(screen.getByText(/Skipped broken version/)).toBeTruthy();
    expect(screen.getByTestId("cli-remote-versions-codex").textContent).toContain(
      "Ubuntu WSL (WSL): 0.159.0",
    );
  });

  it("shows which file was found and why it was left alone for report-only rows", () => {
    renderWithClient(
      <ProviderCliUpdateInfo
        entry={makeEntry({
          providerId: "opencode",
          displayName: "OpenCode",
          executablePath: "C:\\Users\\me\\custom\\opencode.cmd",
          ownership: "unknown",
          ownershipReason:
            "Not in a known installer folder and no matching @opencode/cli package was found beside it",
          updateCommand: null,
          canAutoUpdate: false,
          canRollback: false,
        })}
        onUpdate={vi.fn()}
        updating={false}
      />,
    );
    expect(screen.queryByTestId("cli-update-now-opencode")).toBeNull();
    expect(screen.getByText(/no matching @opencode\/cli package/)).toBeTruthy();
    expect(screen.getByText("C:\\Users\\me\\custom\\opencode.cmd")).toBeTruthy();
  });
});

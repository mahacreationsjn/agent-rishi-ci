import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { VideoSettings } from "@/components/settings/sections-video";
import { SettingRow } from "@/components/settings/settings-ui";
import { TelegramApprovalSettings } from "@/components/settings/telegram-approval-settings";
import { ProjectTile } from "@/components/shell/sidebar/project-group";
import { createMockClient } from "@/lib/api/mock";
import { renderWithClient } from "./utils";

describe("settings rows", () => {
  it("wrap a wide control under its label instead of covering it", () => {
    renderWithClient(
      <SettingRow label="Provider">
        <input aria-label="Provider" />
      </SettingRow>,
    );
    const control = screen.getByRole("textbox").parentElement as HTMLElement;
    expect(control.parentElement?.className).toContain("flex-wrap");
    expect(control.className).toContain("max-w-full");
    expect(control.className).not.toContain("shrink-0");
  });

  it.each([
    ["Gemini API key", <VideoSettings key="video" />],
    ["Telegram bot token", <TelegramApprovalSettings key="telegram" />],
  ])("show what the %s field is for", async (label, section) => {
    renderWithClient(section);
    expect(await screen.findByLabelText(label)).toBeTruthy();
    expect(screen.getByText(label)).toBeTruthy();
  });
});

describe("project tile", () => {
  it("has a letter colour for each theme", async () => {
    const { projects } = await createMockClient().getSnapshot();
    const project = projects[0];
    if (!project) throw new Error("no project in the mock");
    const { container } = renderWithClient(<ProjectTile project={project} />);
    const tile = container.firstElementChild as HTMLElement;
    expect(tile.className).toMatch(/(^| )text-\[oklch\(0\.45/);
    expect(tile.className).toMatch(/dark:text-\[oklch\(0\.8/);
    expect(tile.style.color).toBe("");
  });
});

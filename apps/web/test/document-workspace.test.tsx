import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createMockClient } from "@/lib/api/mock";
import { ProjectPage } from "@/routes/project";
import { renderWithClient } from "./utils";

describe("document workspace", () => {
  it("keeps sessions and Planning available from a legacy GitHub link", async () => {
    const client = createMockClient();
    const snapshot = await client.getSnapshot();
    const local = snapshot.projects.find((project) => project.kind === "local");
    if (!local) throw new Error("Missing local project fixture");
    const project = { ...local, isGitRepo: false };
    client.getSnapshot = async () => ({ ...snapshot, projects: [project], sessions: [] });
    const vision = vi.spyOn(client.factory, "vision");
    const factory = vi.spyOn(client.factory, "status");

    renderWithClient(<ProjectPage projectId={project.id} tab="github" />, client, {
      withRouter: true,
    });

    expect(
      (await screen.findByRole("tab", { name: "Overview" })).getAttribute("aria-selected"),
    ).toBe("true");
    expect(screen.getByRole("tab", { name: "Planning" })).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "GitHub" })).toBeNull();
    expect(screen.getByRole("link", { name: "New session" })).toBeTruthy();
    expect(
      screen.getByText("No active sessions. New sessions work directly in this folder."),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Autonomy mode: Manual" }));
    const dialog = await screen.findByRole("dialog", { name: "Autonomy mode" });
    expect(within(dialog).getByRole("button", { name: /assisted/i })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /factory/i })).toBeNull();
    expect(vision).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
  });
});

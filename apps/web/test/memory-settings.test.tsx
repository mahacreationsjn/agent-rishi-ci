import type { Project } from "@agent-rishi/contracts";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { MemorySettings, ProjectMemory } from "@/components/settings/memory";
import { createMockClient } from "@/lib/api/mock";
import { renderWithClient } from "./utils";

const rows = () => screen.queryAllByTestId("memory-entry").map((r) => r.textContent ?? "");

describe("Settings › Memory", () => {
  it("adds, changes and forgets what the user wants remembered", async () => {
    const user = userEvent.setup();
    const client = createMockClient();
    const { projects } = await client.getSnapshot();
    const project = projects[0] as Project;
    renderWithClient(<MemorySettings />, client);
    expect(await screen.findByText(/Nothing yet/)).toBeTruthy();

    await user.type(screen.getByLabelText("What to remember"), "Answer in Telugu");
    await user.click(screen.getByRole("button", { name: "Remember" }));
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(rows()[0]).toMatch(/Answer in Telugu.*Every project/);
    expect((screen.getByLabelText("What to remember") as HTMLTextAreaElement).value).toBe("");

    await user.type(screen.getByLabelText("What to remember"), "Prices are in rupees");
    await screen.findByRole("option", { name: project.name });
    await user.selectOptions(screen.getByLabelText("Remember for"), project.id);
    await user.click(screen.getByRole("button", { name: "Remember" }));
    await waitFor(() => expect(rows()).toHaveLength(2));
    expect(rows().join()).toContain(project.name);

    await user.click(screen.getByRole("button", { name: "Change: Answer in Telugu" }));
    const box = screen.getByLabelText("Change what is remembered");
    await user.clear(box);
    await user.type(box, "Answer in English");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(rows().join()).toContain("Answer in English"));
    expect(rows().join()).not.toContain("Telugu");

    await user.click(screen.getByRole("button", { name: "Forget: Answer in English" }));
    await waitFor(() => expect(rows()).toHaveLength(1));
  });

  it("says why something can't be saved, and keeps what was typed", async () => {
    const user = userEvent.setup();
    const client = createMockClient();
    client.memory.remember = async () => {
      throw new Error("Passwords, keys and other secrets can't be kept in the memory");
    };
    renderWithClient(<MemorySettings />, client);
    await user.type(await screen.findByLabelText("What to remember"), "my key is 1234");
    await user.click(screen.getByRole("button", { name: "Remember" }));
    expect((await screen.findByRole("alert")).textContent).toContain("can't be kept");
    expect((screen.getByLabelText("What to remember") as HTMLTextAreaElement).value).toContain(
      "1234",
    );
  });

  it("turns the memory off for the conversations", async () => {
    const user = userEvent.setup();
    const client = createMockClient();
    renderWithClient(<MemorySettings />, client);
    await user.click(await screen.findByRole("switch", { name: "Use the memory" }));
    await waitFor(async () =>
      expect((await client.getSnapshot()).settings.memory.inConversations).toBe(false),
    );
  });
});

describe("what agents suggest", () => {
  it("waits on both pages until the user approves or dismisses it", async () => {
    const user = userEvent.setup();
    const client = createMockClient();
    const project = (await client.getSnapshot()).projects[0] as Project;
    const shown = renderWithClient(<MemorySettings />, client);
    const all = await screen.findAllByTestId("memory-learned");
    expect(all[0]?.textContent).toContain(project.name);
    await user.click(
      within(all[1] as HTMLElement).getByRole("button", { name: /^Dismiss: The tests need/ }),
    );
    await waitFor(() =>
      expect(screen.queryAllByTestId("memory-learned")).toHaveLength(all.length - 1),
    );
    shown.unmount();

    renderWithClient(<ProjectMemory project={project} />, client);
    await user.click(await screen.findByRole("button", { name: /^Approve: The tests need/ }));
    expect(await screen.findByRole("button", { name: /^Forget: The tests need/ })).toBeTruthy();
    expect(screen.queryByText("Suggested by agents")).toBeNull();
  });

  it("is off until the user turns it on, and can't be on without the memory", async () => {
    const user = userEvent.setup();
    const client = createMockClient();
    const shown = renderWithClient(<MemorySettings />, client);
    const work = () => screen.findByRole("switch", { name: "Also in agents' work" });
    expect((await work()).getAttribute("aria-checked")).toBe("false");
    await user.click(await work());
    await waitFor(async () =>
      expect((await client.getSnapshot()).settings.memory.inAgentWork).toBe(true),
    );
    shown.unmount();
    await client.updateSettings({ memory: { inConversations: false } });
    renderWithClient(<MemorySettings />, client);
    await waitFor(async () => expect((await work()).hasAttribute("disabled")).toBe(true));
    expect((await work()).getAttribute("aria-checked")).toBe("false");
  });
});

describe("a project's memory", () => {
  it("keeps a note out and takes it back, and offers no change to it", async () => {
    const user = userEvent.setup();
    const client = createMockClient();
    const project = (await client.getSnapshot()).projects[0] as Project;
    renderWithClient(<ProjectMemory project={project} />, client);
    const note = await screen.findByTestId("memory-copy");
    const text = within(note).getByTestId("memory-text").textContent ?? "";
    expect(within(note).queryByRole("button", { name: /^Change/ })).toBeNull();
    await user.click(within(note).getByRole("button", { name: `Keep out: ${text}` }));
    const back = await screen.findByRole("button", { name: `Use again: ${text}` });
    await user.click(back);
    expect(await screen.findByRole("button", { name: `Keep out: ${text}` })).toBeTruthy();
    expect(screen.queryByLabelText("Remember for")).toBeNull();
  });
});

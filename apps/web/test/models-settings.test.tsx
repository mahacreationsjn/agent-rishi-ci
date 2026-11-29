import type { CatalogModel } from "@agent-rishi/contracts";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { capabilityTitle, ModelSettings } from "@/components/settings/sections-models";
import { createMockClient } from "@/lib/api/mock";
import { renderWithClient } from "./utils";

const model = (over: Partial<CatalogModel>): CatalogModel => ({
  source: "sign-in:claude",
  sourceLabel: "Claude Code sign-in",
  model: "m",
  name: null,
  capabilities: [],
  origins: {},
  removed: [],
  allowed: [],
  ...over,
});

describe("Settings › Models", () => {
  it("lists the profiles, with an error marked, and each source's models", async () => {
    const user = userEvent.setup();
    renderWithClient(<ModelSettings />, createMockClient(), { withRouter: true });
    const select = await screen.findByLabelText("Model profile");
    await waitFor(() =>
      expect(
        within(select)
          .getAllByRole("option")
          .map((o) => o.textContent),
      ).toEqual(["Built-in: everything", "Team", "broken (has an error)"]),
    );
    const groups = await screen.findAllByTestId("model-group");
    expect(groups.map((g) => g.textContent)).toEqual([
      expect.stringContaining("Claude Code sign-in"),
      expect.stringContaining("Codex sign-in"),
    ]);
    await user.click(within(groups[0] as HTMLElement).getByRole("button", { name: /Claude Code/ }));
    const chat = screen.getByRole("button", { name: "Chat for demo-opus" });
    expect(chat.getAttribute("aria-pressed")).toBe("false");
    expect(
      screen.getByRole("button", { name: "Code agent for demo-opus" }).getAttribute("aria-pressed"),
    ).toBe("true");
    await user.click(chat);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Chat for demo-opus" }).getAttribute("aria-pressed"),
      ).toBe("true"),
    );
  });

  it("turns a probed capability off and back on without leaving a change behind", async () => {
    const user = userEvent.setup();
    const client = createMockClient();
    renderWithClient(<ModelSettings />, client, { withRouter: true });
    const [claude] = await screen.findAllByTestId("model-group");
    await user.click(within(claude as HTMLElement).getByRole("button", { name: /Claude Code/ }));
    const agent = () => screen.getByRole("button", { name: "Code agent for demo-haiku" });
    await user.click(agent());
    await waitFor(() => expect(agent().getAttribute("aria-pressed")).toBe("false"));
    expect(agent().getAttribute("title")).toBe("Code agent: you took it away");
    await user.click(agent());
    await waitFor(() => expect(agent().getAttribute("aria-pressed")).toBe("true"));
    // Back to what probing gives: the model has no change of its own left.
    const haiku = (await client.models.catalog()).models.find((m) => m.model === "demo-haiku");
    expect(haiku).toMatchObject({ removed: [], origins: { "code-agent": ["probe"] } });
  });

  it("names where a capability came from", () => {
    const probed = model({ capabilities: ["code-agent"], origins: { "code-agent": ["probe"] } });
    expect(capabilityTitle(probed, "code-agent")).toBe("Code agent: from checked");
    expect(capabilityTitle(model({ removed: ["chat"] }), "chat")).toBe("Chat: you took it away");
    expect(capabilityTitle(model({}), "video")).toBe("Video: not given");
  });

  it("recovers from a profile name no file has by choosing the built-in profile", async () => {
    const user = userEvent.setup();
    const client = createMockClient();
    await client.updateSettings({ models: { profile: "" } });
    renderWithClient(<ModelSettings />, client, { withRouter: true });
    const select = (await screen.findByLabelText("Model profile")) as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe(""));
    expect(within(select).getByRole("option", { name: "(empty name) (missing)" })).toBeTruthy();
    await user.selectOptions(select, "Built-in: everything");
    await waitFor(async () =>
      expect((await client.getSnapshot()).settings.models.profile).toBeNull(),
    );
  });
});

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ModelSettings } from "@/components/settings/sections-models";
import { createMockClient } from "@/lib/api/mock";
import {
  emptyRow,
  patternsOf,
  profileFileName,
  profileFromRows,
  rowsFromProfile,
} from "@/lib/profile-rules";
import { renderWithClient } from "./utils";

describe("a profile's rules as rows", () => {
  it("round-trip, and leave out rows with no source or no model", () => {
    const profile = {
      version: 1 as const,
      name: "Team",
      description: "Ours",
      allow: {
        "*": [{ source: "sign-in:claude", models: ["opus"] }],
        chat: [{ source: "connection:Work", baseUrl: "https://llm.example/v1", models: ["*"] }],
        "code-agent": [{ source: "sarvam-ai", models: ["sarvam-*", "kimi-*"] }],
      },
      tags: { indic: [{ source: "sarvam-ai", models: ["sarvam-*"] }] },
    };
    const rows = rowsFromProfile(profile);
    expect(rows.map((r) => [r.part, r.capability, r.models])).toEqual([
      ["allow", "*", "opus"],
      ["allow", "code-agent", "sarvam-*, kimi-*"],
      ["allow", "chat", "*"],
      ["tags", "indic", "sarvam-*"],
    ]);
    const blank = { ...emptyRow("allow"), models: " , " };
    expect(profileFromRows({ name: " Team ", description: "Ours" }, [...rows, blank])).toEqual(
      profile,
    );
  });

  it("split model patterns on commas and spaces, and make a file name from what is typed", () => {
    expect(patternsOf("a, b  c,,d")).toEqual(["a", "b", "c", "d"]);
    expect(profileFileName(" My Team! ")).toBe("my-team-");
    expect(profileFileName("Sales_2026")).toBe("sales_2026");
  });
});

describe("Settings › Models › Profile files", () => {
  it("makes a profile from the built-in one, edits a rule and saves it", async () => {
    const user = userEvent.setup();
    const client = createMockClient();
    renderWithClient(<ModelSettings />, client, { withRouter: true });
    await user.type(await screen.findByLabelText("New profile name"), "Sales");
    await user.click(screen.getByRole("button", { name: "Make" }));
    const editor = await screen.findByTestId("profile-editor");
    const rows = within(editor).getAllByTestId("rule-row");
    expect(rows).toHaveLength(1);
    const models = within(rows[0] as HTMLElement).getByLabelText("Models");
    await user.clear(models);
    await user.type(models, "demo-*");
    await user.click(within(editor).getByRole("button", { name: "Give a capability" }));
    await user.click(within(editor).getByRole("button", { name: "Save sales.yaml" }));
    await waitFor(async () =>
      expect((await client.models.profileFile("sales")).profile).toMatchObject({
        name: "Sales",
        allow: { "*": [{ source: "*", models: ["demo-*"] }] },
        tags: { chat: [{ source: "*", models: ["*"] }] },
      }),
    );
  });

  it("never saves over an edit made since the form was opened", async () => {
    const user = userEvent.setup();
    const client = createMockClient();
    renderWithClient(<ModelSettings />, client, { withRouter: true });
    const files = await screen.findAllByTestId("profile-file");
    const team = files.find((f) => f.textContent?.includes("team.yaml")) as HTMLElement;
    await user.click(within(team).getByRole("button", { name: "Edit" }));
    const editor = await screen.findByTestId("profile-editor");
    // Another tab saves the file meanwhile.
    const now = await client.models.profileFile("team");
    await client.models.saveProfile("team", {
      profile: { version: 1, name: "From elsewhere" },
      digest: now.digest,
    });
    await user.click(within(editor).getByRole("button", { name: "Save team.yaml" }));
    await waitFor(async () =>
      expect((await client.models.profileFile("team")).profile?.name).toBe("From elsewhere"),
    );
  });

  it("shows a broken file's error and text instead of a form", async () => {
    const user = userEvent.setup();
    renderWithClient(<ModelSettings />, createMockClient(), { withRouter: true });
    const files = await screen.findAllByTestId("profile-file");
    const broken = files.find((f) => f.textContent?.includes("broken.yaml")) as HTMLElement;
    await user.click(within(broken).getByRole("button", { name: "Edit" }));
    const shown = await screen.findByTestId("profile-broken");
    expect(shown.textContent).toMatch(/isn't a valid profile/);
    expect(shown.textContent).toContain("allow: 3");
  });

  it("asks before deleting a file", async () => {
    const user = userEvent.setup();
    const client = createMockClient();
    renderWithClient(<ModelSettings />, client, { withRouter: true });
    await user.click(await screen.findByRole("button", { name: "Delete team" }));
    await user.click(screen.getByRole("button", { name: "Delete team.yaml" }));
    await waitFor(async () =>
      expect((await client.models.profiles()).profiles.map((p) => p.name)).toEqual(["broken"]),
    );
  });
});

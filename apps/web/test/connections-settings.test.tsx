import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ConnectionSettings } from "@/components/settings/sections-connections";
import { createMockClient } from "@/lib/api/mock";
import { toolCheckState, toolCheckWarning } from "@/lib/model-tool-check";
import { renderWithClient } from "./utils";

const isDisabled = (el: Element) => (el as HTMLButtonElement).disabled;

describe("Settings › Connections", () => {
  it("needs a Vault key, then saves and verifies a provider connection", async () => {
    const user = userEvent.setup();
    const client = createMockClient();
    await client.vault.create({
      kind: "api-credential",
      name: "My Anthropic key",
      provider: "anthropic",
      value: "sk-ant-test-0123456789",
    });
    await client.vault.create({
      kind: "api-credential",
      name: "My OpenAI key",
      provider: "openai",
      value: "sk-openai-test-0123456789",
    });
    renderWithClient(<ConnectionSettings />, client, { withRouter: true });
    expect(await screen.findByText("No connections yet.")).toBeTruthy();

    const save = screen.getByRole("button", { name: "Save and check" });
    expect(isDisabled(save)).toBe(true);
    // Only Anthropic keys are offered for Anthropic.
    const keySelect = screen.getByLabelText("Connection key");
    await waitFor(() =>
      expect(
        within(keySelect)
          .getAllByRole("option")
          .map((o) => o.textContent),
      ).toEqual(["Choose a key", "My Anthropic key"]),
    );
    await user.selectOptions(keySelect, "My Anthropic key");
    await user.click(save);

    const row = await screen.findByTestId("connection");
    expect(within(row).getByTestId("connection-level").textContent).toBe("Verified");
    expect(row.textContent).toMatch(/Anthropic · 2 models · Listed 2 models/);
  });

  it("takes a local server by its base URL, without a key", async () => {
    const user = userEvent.setup();
    renderWithClient(<ConnectionSettings />, createMockClient(), { withRouter: true });
    await user.selectOptions(
      await screen.findByLabelText("Connection provider"),
      "openai-compatible",
    );
    const save = screen.getByRole("button", { name: "Save and check" });
    expect(isDisabled(save)).toBe(true);
    await user.type(screen.getByLabelText("Base URL"), "http://127.0.0.1:11434/v1");
    await user.click(save);
    const row = await screen.findByTestId("connection");
    expect(within(row).getByTestId("connection-level").textContent).toBe("Verified");
  });

  it("shows a server without a model list as not verified, and keeps models added by hand", async () => {
    const user = userEvent.setup();
    const client = createMockClient();
    const key = await client.vault.create({
      kind: "api-credential",
      name: "Host key",
      provider: "local",
      value: "host-test-0123456789",
    });
    await client.connections.create({
      name: "Host",
      provider: "openai-compatible",
      baseUrl: "https://llm.example.test/no-models",
      vaultItemId: key.id,
    });
    renderWithClient(<ConnectionSettings />, client, { withRouter: true });
    const row = await screen.findByTestId("connection");
    expect(within(row).getByTestId("connection-level").textContent).toBe("Key found, not verified");

    await user.click(within(row).getByRole("button", { name: /Host/ }));
    expect(within(row).getByTestId("connection-check").textContent).toMatch(/by hand/);
    await user.type(within(row).getByLabelText("Models added by hand"), "model-a, model-b");
    await user.click(within(row).getByRole("button", { name: "Save models" }));
    await waitFor(() => expect(within(row).getAllByTestId("connection-model")).toHaveLength(2));
    const states = () =>
      within(row)
        .getAllByTestId("model-tool-check")
        .map((s) => s.textContent);
    expect(states()).toEqual(["Not checked", "Not checked"]);
  });

  it("says why a model can't run a session, instead of only that it didn't pass", () => {
    const note = "Not a chat model (decision), so no session can run on it.";
    const check = (result: "passed" | "failed") => ({ at: "", result, message: "HTTP 400" });
    expect(toolCheckState(null, note)).toEqual({ text: note, tone: "warn" });
    expect(toolCheckState(check("failed"), note).text).toBe(note);
    expect(toolCheckState(check("failed")).text).toBe("Didn't pass the tool-call check");
    // Access that was turned on since: the check knows better than the list.
    expect(toolCheckState(check("passed"), note).tone).toBe("done");
    const model = { id: "m", name: null, manual: false, toolCheck: check("failed"), note };
    expect(toolCheckWarning(model)).toContain(note);
  });

  it("runs the tool-call check on a model, which verifies a server without a model list", async () => {
    const user = userEvent.setup();
    const client = createMockClient();
    const c = await client.connections.create({
      name: "Host",
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:8000/no-models",
    });
    await client.connections.update(c.id, { manualModels: ["model-a", "model-small"] });
    renderWithClient(<ConnectionSettings />, client, { withRouter: true });
    const row = await screen.findByTestId("connection");
    expect(within(row).getByTestId("connection-level").textContent).toBe("Not verified");
    await user.click(within(row).getByRole("button", { name: /Host/ }));

    await user.click(
      within(row).getByRole("button", { name: "Run the tool-call check on model-small" }),
    );
    await waitFor(() =>
      expect(within(row).getAllByTestId("model-tool-check")[1]?.textContent).toBe(
        "Didn't pass the tool-call check",
      ),
    );
    // A model that didn't pass verifies nothing.
    expect(within(row).getByTestId("connection-level").textContent).toBe("Not verified");

    await user.click(
      within(row).getByRole("button", { name: "Run the tool-call check on model-a" }),
    );
    await waitFor(() =>
      expect(within(row).getByTestId("connection-level").textContent).toBe("Verified"),
    );
    await waitFor(() =>
      expect(within(row).getAllByTestId("model-tool-check")[0]?.textContent).toBe(
        "Passed the tool-call check",
      ),
    );
  });
});

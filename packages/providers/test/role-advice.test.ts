import { describe, expect, it } from "vitest";
import { AcpPolicy } from "../src/acp/policy";
import { ClaudePolicy } from "../src/claude/permissions";
import { classifyCodexError } from "../src/codex/errors";
import { OpenCodePolicy } from "../src/opencode/policy";

const ctx = { cwd: "/work/project" };
const command = "echo x > stats.js";

/** What a refused writing command says, for a role (orchestrator, PM) and for a read-only agent. */
const refusals: Record<string, (role: boolean) => string | undefined> = {
  claude: (role) =>
    new ClaudePolicy(role ? "auto" : "read_only", ctx, role).denial("Bash", { command }),
  acp: (role) => {
    const call = { toolCallId: "c1", kind: "execute" as const, rawInput: { command } };
    const d = new AcpPolicy(role ? "auto" : "read_only", ctx, role).decide(call as never);
    return d.kind === "deny" ? d.message : undefined;
  },
  opencode: (role) => {
    const d = new OpenCodePolicy(role ? "auto" : "read_only", ctx, role).decide({
      request: { action: "shell", resources: [command] },
      input: { command },
    } as never);
    return d.kind === "deny" ? d.message : undefined;
  },
};

describe("a refused command in a role's session", () => {
  it.each(Object.keys(refusals))("says who does the work instead (%s)", (provider) => {
    expect(refusals[provider]?.(true)).toMatch(/read-only: .*`start_session`.*`ask_pm`/s);
    // An agent at the read-only level has no one to pass the work to.
    expect(refusals[provider]?.(false)).toBeTruthy();
    expect(refusals[provider]?.(false)).not.toContain("start_session");
  });
});

it("knows a model a ChatGPT plan doesn't have by Codex's message", () => {
  const message = "The 'x' model is not supported when using Codex with a ChatGPT account.";
  expect(classifyCodexError(null, message)).toBe("model_refused");
  expect(classifyCodexError("unauthorized", "Sign in again")).toBe("auth");
});

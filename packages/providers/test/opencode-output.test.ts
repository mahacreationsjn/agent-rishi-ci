import { describe, expect, it } from "vitest";
import { hiderOf, openCodeServerEnv } from "../src/opencode/server";

describe("OpenCode's own output", () => {
  it("shows none of the secrets it was started with", () => {
    const env = openCodeServerEnv(
      { PATH: "/bin" },
      undefined,
      "server-password-1",
      {
        mcp: {
          servers: { "agent-rishi": { headers: { Authorization: "Bearer session-token-1" } } },
        },
      },
      { model: "acme/large-model", provider: { acme: { options: { apiKey: 'pro"ject-key-1' } } } },
    );
    const hide = hiderOf(env);
    const said = `bad config: ${env.OPENCODE_CONFIG_CONTENT} (${env.OPENCODE_PASSWORD}), token session-token-1`;
    const shown = hide(said);
    for (const secret of ["server-password-1", "session-token-1", "ject-key-1"])
      expect(shown).not.toContain(secret);
    expect(shown).toContain("acme/large-model");
    expect(hide("listening on 127.0.0.1")).toBe("listening on 127.0.0.1");
  });
});

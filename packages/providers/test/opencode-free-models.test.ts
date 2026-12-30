import { describe, expect, it } from "vitest";
import { freeModelRefusal } from "../src/opencode/one-shot";

describe("a small job on a free OpenCode model", () => {
  it("says that OpenCode runs those only in sessions, not that a limit was reached", () => {
    const refused = new Error(
      "POST /api/experimental/generate/text: Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going",
    );
    expect(freeModelRefusal(refused)?.message).toMatch(/only in agent sessions/);
    expect(freeModelRefusal(refused)?.message).not.toMatch(/limit reached/);
  });

  it("leaves every other error as it is", () => {
    expect(freeModelRefusal(new Error("Usage limit reached. Try again at 5 pm"))).toBeUndefined();
    expect(freeModelRefusal("no")).toBeUndefined();
  });
});

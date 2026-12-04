import { EditionConfig } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { edition } from "../src/index";

describe("Agent Rishi Solo", () => {
  it("is the solo edition, for Windows and Linux", () => {
    expect(edition.id).toBe("solo");
    expect(edition.platforms).toEqual(["win32", "linux"]);
  });
  it("ships a manual read-only template through the edition manifest", () => {
    const loaded = EditionConfig.parse(JSON.parse(JSON.stringify(edition)));
    expect(loaded.automationTemplates).toEqual([
      expect.objectContaining({
        id: "solo-review",
        trigger: { type: "manual" },
        action: expect.objectContaining({ autonomy: "read_only" }),
        starter: false,
      }),
    ]);
  });
});

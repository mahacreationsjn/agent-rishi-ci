import { EditionConfig } from "@agent-rishi/contracts";
import { describe, expect, it } from "vitest";
import { edition } from "../src/index";

describe("Agent Rishi Enterprise", () => {
  it("is the enterprise edition, for Linux only", () => {
    expect(edition.id).toBe("enterprise");
    expect(edition.platforms).toEqual(["linux"]);
  });
  it("ships a manual read-only template through the edition manifest", () => {
    const loaded = EditionConfig.parse(JSON.parse(JSON.stringify(edition)));
    expect(loaded.automationTemplates).toEqual([
      expect.objectContaining({
        id: "enterprise-review",
        trigger: { type: "manual" },
        action: expect.objectContaining({ autonomy: "read_only" }),
        starter: false,
      }),
    ]);
  });
});

import type { ItemOf } from "@agent-rishi/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AssistantMessage } from "../src/components/thread/messages";

const message = (text: string): ItemOf<"assistant_message"> => ({
  id: "m1",
  kind: "assistant_message",
  status: "completed",
  text,
});

/** Some models (sarvam-105b) send a blank line before each tool call. */
describe("a blank assistant message", () => {
  it("shows nothing once it is complete, and a real one shows", () => {
    expect(renderToStaticMarkup(<AssistantMessage item={message("\n")} streaming={false} />)).toBe(
      "",
    );
    expect(
      renderToStaticMarkup(<AssistantMessage item={message("\nDone")} streaming={false} />),
    ).toContain("Done");
  });
});

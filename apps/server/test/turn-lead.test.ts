import { type Item, WAKE_TEXT } from "@agent-rishi/contracts";
import { expect, it } from "vitest";
import { startedByUser } from "../src/services/sessions/turn-lead";

const message = (text: string, from?: string) =>
  ({
    kind: "user_message",
    id: "u",
    status: "completed",
    input: { text, attachments: [], from },
  }) as Item;

it("knows whose words started a turn", () => {
  expect(startedByUser([message("What's next?")])).toBe(true);
  expect(startedByUser([message("<agent_rishi_status>x</agent_rishi_status>\n\nHello")])).toBe(
    true,
  );
  expect(startedByUser([message("Look at #4", "pm")])).toBe(false);
  expect(
    startedByUser([message(`<agent_rishi_updates>an issue</agent_rishi_updates>\n\n${WAKE_TEXT}`)]),
  ).toBe(false);
  expect(startedByUser([])).toBe(false);
});

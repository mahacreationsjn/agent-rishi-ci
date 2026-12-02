import { describe, expect, it } from "vitest";
import { RouteChoice, RouteList, routeList, routeNotice, SessionRoute } from "../src/routing";
import { Settings } from "../src/settings";

const con = `connection:con_${"a".repeat(32)}`;

describe("routing lists", () => {
  it("take a CLI's default only for a sign-in, and each choice once", () => {
    expect(RouteChoice.parse({ source: "sign-in:claude", model: null })).toEqual({
      source: "sign-in:claude",
      model: null,
    });
    expect(RouteChoice.safeParse({ source: con, model: null }).success).toBe(false);
    expect(RouteChoice.safeParse({ source: con, model: "grok-a" }).success).toBe(true);
    expect(
      RouteChoice.safeParse({ source: "media:image:openai", model: "gpt-image-2" }).success,
    ).toBe(false);
    const twice = [
      { source: "sign-in:claude", model: "opus" },
      { source: "sign-in:claude", model: "opus" },
    ];
    expect(RouteList.safeParse(twice).success).toBe(false);
  });

  it("load loosely: an entry that doesn't parse is left out, and settings never reset", () => {
    const settings = Settings.parse({
      routing: {
        agent: [
          { source: "sign-in:claude", model: "opus" },
          { nope: 1 },
          "x",
          { source: con, model: null },
        ],
        pm: "not a list",
      },
    });
    expect(routeList(settings.routing.agent)).toEqual([
      { source: "sign-in:claude", model: "opus" },
    ]);
    expect(settings.routing.pm).toEqual([]);
    expect(Settings.parse({ routing: 7 }).routing).toEqual({
      orchestrator: [],
      pm: [],
      agent: [],
      utility: [],
    });
  });

  it("say why a start passed choices over, and nothing when none was", () => {
    const route = SessionRoute.parse({
      role: "agent",
      chosen: { source: "sign-in:codex", model: "gpt-x", label: "Codex sign-in" },
      skipped: [
        {
          choice: { source: "sign-in:claude", model: null },
          label: "Claude Code sign-in",
          reason: "usage_limit",
          detail: "Claude Code sign-in is at its usage limit",
          until: "2026-11-29T14:00:00.000Z",
        },
      ],
    });
    expect(routeNotice(route, () => "14:00")).toBe(
      "Started on Codex sign-in (gpt-x): Claude Code sign-in: Claude Code sign-in is at its usage limit until 14:00.",
    );
    expect(routeNotice({ ...route, skipped: [] })).toBeNull();
  });
});

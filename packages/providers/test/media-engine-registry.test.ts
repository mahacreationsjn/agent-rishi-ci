import { expect, it } from "vitest";
import { type MediaEngineAvailability, MediaEngineRegistry } from "../src";

const engine = (id: string, detect: () => Promise<MediaEngineAvailability>) => ({
  kind: "image" as const,
  id,
  label: id,
  defaultModel: "",
  capabilities: { requiresApiKey: true },
  detect,
});

it("picks another engine when one can't read its credential", async () => {
  const broken = engine("broken", async () => {
    throw new Error("keychain locked");
  });
  const working = engine("working", async () => ({ available: true }));
  const registry = new MediaEngineRegistry("image", [broken, working]);

  expect((await registry.pick("auto")).engine?.id).toBe("working");
  expect(await registry.pick("broken")).toMatchObject({ engine: null, code: "unavailable" });
});

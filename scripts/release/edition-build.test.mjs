import { join } from "node:path";
import { describe, expect, it } from "vitest";
import config from "../../apps/desktop/electron-builder.config.mjs";
import {
  editionInstallers,
  editionOutput,
  editionPackaging,
  loadEdition,
} from "./edition-build.mjs";

describe("edition builds", () => {
  it.each([
    ["solo", "linux"],
    ["solo", "win32"],
    ["enterprise", "linux"],
  ])("loads %s to build on %s", async (id, platform) => {
    const edition = await loadEdition(id, platform);
    expect(edition.id).toBe(id);
  });

  it.each([
    ["enterprise", "win32", /does not ship on win32/],
    ["solo", "darwin", /does not ship on darwin/],
    ["../solo", "linux", /Unknown edition/],
  ])("refuses %s on %s before packing", async (id, platform, message) => {
    await expect(loadEdition(id, platform)).rejects.toThrow(message);
  });

  it("isolates packaging identities, output folders and the legacy release feed", async () => {
    const solo = await loadEdition("solo", "linux");
    const enterprise = await loadEdition("enterprise", "linux");
    const soloConfig = editionPackaging(config, solo, "linux");
    const enterpriseConfig = editionPackaging(config, enterprise, "linux");
    expect(soloConfig.directories.output).toBe(join("release-editions", "solo", "linux"));
    expect(editionOutput(solo, "win32")).toBe(join("release-editions", "solo", "win32"));
    expect(soloConfig.directories.app).not.toBe(enterpriseConfig.directories.app);
    expect(soloConfig.appId).toBe("dev.agent-rishi.app.solo");
    expect(enterpriseConfig.appId).toBe("dev.agent-rishi.app.enterprise");
    expect(soloConfig.nsis.shortcutName).toBe("Agent Rishi Solo");
    expect(enterpriseConfig.linux.executableName).toBe("agent-rishi-enterprise");
    expect(enterpriseConfig.publish).toBeNull();
    expect(enterpriseConfig.protocols[0].schemes).toEqual(["agent-rishi-enterprise"]);
    expect(soloConfig.protocols[0].schemes).toEqual(["agent-rishi-solo"]);
    expect(editionPackaging(config, solo, "linux", true).publish[0].repo).toBe(
      "agent-rishi-solo-releases",
    );
    expect(editionPackaging(config, enterprise, "linux", true).publish[0].repo).toBe(
      "agent-rishi-enterprise-releases",
    );
    expect(() =>
      editionPackaging(
        config,
        { ...solo, releaseRepository: enterprise.releaseRepository },
        "linux",
        true,
      ),
    ).toThrow(/needs its own/);
    expect(config.publish[0].provider).toBe("github");
    expect(config.protocols[0].schemes).toEqual(["agent-rishi"]);
  });

  it("requires the installer formats for the host and omits update metadata", async () => {
    const edition = await loadEdition("solo", "linux");
    const linux = ["solo.AppImage", "solo.deb", "latest-linux.yml", "linux-unpacked"];
    expect(editionInstallers(linux, edition, "linux")).toEqual(["solo.AppImage", "solo.deb"]);
    expect(() => editionInstallers(["solo.AppImage"], edition, "linux")).toThrow(/No .deb/);
    expect(editionInstallers(["solo.exe", "solo.exe.blockmap"], edition, "win32")).toEqual([
      "solo.exe",
    ]);
  });
});

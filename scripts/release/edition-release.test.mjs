import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectEditionAssets, editionReleasePlan, releaseAssetNames } from "./edition-release.mjs";
import { sha256sums } from "./local-release.mjs";

const version = "0.8.1";

describe("edition release", () => {
  let temp;
  afterEach(() => {
    if (temp) rmSync(temp, { recursive: true, force: true });
  });

  it("selects both Solo platforms and only Linux for Enterprise", async () => {
    const solo = await editionReleasePlan("solo-v0.8.1", version);
    const enterprise = await editionReleasePlan("enterprise-v0.8.1", version);
    expect(solo.include.map(({ platform }) => platform)).toEqual(["win32", "linux"]);
    expect(enterprise.include.map(({ platform }) => platform)).toEqual(["linux"]);
    expect(solo.repository).not.toBe(enterprise.repository);
    await expect(editionReleasePlan("v0.8.1", version)).rejects.toThrow(/Invalid edition/);
    await expect(editionReleasePlan("solo-v0.8.2", version)).rejects.toThrow(/Invalid edition/);
  });

  it("collects only a complete checksum-verified platform set", async () => {
    temp = mkdtempSync(join(tmpdir(), "rishi-edition-release-"));
    const plan = await editionReleasePlan("solo-v0.8.1", version);
    const expected = [];
    for (const { platform } of plan.include) {
      const source = join(temp, `edition-${platform}`);
      mkdirSync(source);
      const files = releaseAssetNames(plan, platform);
      for (const file of files) writeFileSync(join(source, file), `${platform}:${file}`);
      const sums = `SHA256SUMS-${platform}.txt`;
      writeFileSync(join(source, sums), sha256sums(source, files));
      expected.push(...files, sums);
    }
    const destination = join(temp, "exact");
    collectEditionAssets(plan, temp, destination);
    expect(readdirSync(destination).sort()).toEqual(expected.sort());

    const linux = join(temp, "edition-linux");
    writeFileSync(join(linux, "latest-linux.yml"), "edited");
    expect(() => collectEditionAssets(plan, temp, join(temp, "tampered"))).toThrow(
      /Checksum mismatch/,
    );
    rmSync(linux, { recursive: true });
    expect(() => collectEditionAssets(plan, temp, join(temp, "missing"))).toThrow();
  });
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error: plain .mjs build config without type declarations
import config from "../electron-builder.config.mjs";
// @ts-expect-error: plain .mjs build helper without type declarations
import { bringsNode, checkNode, withOwnNode } from "../scripts/own-node.mjs";
import { ownNode } from "../src/main/own-node";

describe("the macOS app's own Node.js", () => {
  it("is brought on macOS, where the app's binary must run nobody else's script", () => {
    expect(bringsNode("darwin", {})).toBe(true);
    expect(bringsNode("win32", {})).toBe(false);
    expect(bringsNode("linux", {})).toBe(false);

    const mac = withOwnNode(config, { dir: ".stage/node", archs: ["x64"], inspectable: false });
    expect(mac.electronFuses).toMatchObject({
      runAsNode: false,
      enableNodeCliInspectArguments: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableCookieEncryption: true,
    });
    // biome-ignore lint/suspicious/noTemplateCurlyInString: electron-builder fills it in.
    expect(mac.extraResources).toEqual([{ from: ".stage/node/${arch}", to: "node" }]);
    expect(mac.mac).toMatchObject({
      hardenedRuntime: true,
      target: [
        { target: "dmg", arch: ["x64"] },
        { target: "zip", arch: ["x64"] },
      ],
    });
    expect("/x/Agent Rishi.app/Contents/Resources/node/node").toMatch(
      new RegExp(mac.mac.signIgnore[0]),
    );
  });

  it("is refused when it isn't the pinned one", () => {
    expect(() => checkNode(Buffer.from("other"), "arm64")).toThrow(/wrong checksum/);
    expect(() => checkNode(Buffer.from("other"), "ia32")).toThrow(/No Node.js is pinned/);
  });

  it("is found in the app's resources, and only there", () => {
    const resources = mkdtempSync(join(tmpdir(), "agent-rishi-resources-"));
    try {
      expect(ownNode(resources)).toBeUndefined();
      expect(ownNode(undefined)).toBeUndefined();
      mkdirSync(join(resources, "node"));
      writeFileSync(join(resources, "node", "node"), "");
      expect(ownNode(resources)).toBe(join(resources, "node", "node"));
    } finally {
      rmSync(resources, { recursive: true });
    }
  });
});

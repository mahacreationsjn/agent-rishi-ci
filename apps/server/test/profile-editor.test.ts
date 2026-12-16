import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILT_IN_PROFILE, type ModelProfile, Settings } from "@agent-rishi/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ModelService } from "../src/services/models/model-service";
import { ProfileStore, parseProfile } from "../src/services/models/profile";

/** Saving and deleting profile files from Settings (`docs/foundation.md` §5, F7c). */

let dir: string;
let profiles: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agent-rishi-profile-editor-"));
  profiles = join(dir, "profiles");
  mkdirSync(profiles);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const team: ModelProfile = {
  version: 1,
  name: "Team",
  description: "Only what the team agreed on.",
  allow: { "code-agent": [{ source: "sign-in:claude", models: ["opus", "sonnet"] }] },
  tags: { indic: [{ source: "sarvam-ai", models: ["sarvam-*"] }] },
};

describe("saving a profile", () => {
  it("makes a new file that reads back as the same profile, once", () => {
    const store = new ProfileStore(profiles);
    const made = store.save("team", { profile: team, create: true });
    expect(made).toMatchObject({ name: "team", profile: team, error: null });
    const text = readFileSync(join(profiles, "team.yaml"), "utf8");
    expect(text).toMatch(/^# An Agent Rishi model profile/);
    expect(parseProfile(text, "team.yaml")).toEqual({ profile: team });
    expect(() => store.save("team", { profile: team, create: true })).toThrow(
      expect.objectContaining({ code: "profile_exists" }),
    );
    // No temporary file is left beside it.
    expect(store.list().map((p) => p.name)).toEqual(["team"]);
  });

  it("changes a file only as it was read, and keeps its comments outside the rules", () => {
    writeFileSync(
      join(profiles, "team.yaml"),
      "# Our team's models; ask Ravi before changing.\nversion: 1\nname: Team # shown in Settings\nallow: {}\n",
    );
    const store = new ProfileStore(profiles);
    const read = store.file("team");
    const saved = store.save("team", {
      profile: { ...team, name: "Team" },
      digest: read.digest,
    });
    expect(saved.profile).toEqual({ ...team, name: "Team" });
    expect(saved.text).toContain("# Our team's models; ask Ravi before changing.");
    expect(saved.text).toContain("# shown in Settings");
    // The digest read before is stale now: a second save on it would lose this one.
    expect(() => store.save("team", { profile: team, digest: read.digest })).toThrow(
      expect.objectContaining({ code: "profile_changed" }),
    );
    expect(() => store.save("team", { profile: team })).toThrow(
      expect.objectContaining({ code: "profile_changed" }),
    );
    // An edit made by hand meanwhile is never overwritten.
    writeFileSync(join(profiles, "team.yaml"), "version: 1\nname: By hand\n");
    expect(() => store.save("team", { profile: team, digest: saved.digest })).toThrow(
      expect.objectContaining({ code: "profile_changed" }),
    );
    expect(store.file("team").profile?.name).toBe("By hand");
  });

  it("refuses a bad name, a link, a missing file and a profile too large", () => {
    const store = new ProfileStore(profiles);
    for (const bad of ["../x", "Team", ""]) {
      expect(() => store.save(bad, { profile: team, create: true })).toThrow(
        expect.objectContaining({ code: "profile_name" }),
      );
    }
    writeFileSync(join(dir, "elsewhere.yaml"), "version: 1\nname: X\n");
    symlinkSync(join(dir, "elsewhere.yaml"), join(profiles, "linked.yaml"));
    expect(() => store.save("linked", { profile: team, digest: "x" })).toThrow(
      expect.objectContaining({ code: "profile_link" }),
    );
    expect(readFileSync(join(dir, "elsewhere.yaml"), "utf8")).toBe("version: 1\nname: X\n");
    expect(() => store.save("gone", { profile: team, digest: "x" })).toThrow(
      expect.objectContaining({ code: "profile_not_found" }),
    );
    const huge = {
      ...team,
      allow: {
        chat: Array.from({ length: 200 }, (_, i) => ({
          source: "*",
          models: Array.from({ length: 200 }, (_, j) => `model-${i}-${j}-${"x".repeat(20)}`),
        })),
      },
    };
    expect(() => store.save("huge", { profile: huge, create: true })).toThrow(
      expect.objectContaining({ code: "profile_too_large" }),
    );
  });

  it("opens a broken file with its error and text, and never replaces it", () => {
    writeFileSync(join(profiles, "broken.yaml"), "version: 1\nname: [broken");
    const store = new ProfileStore(profiles);
    const file = store.file("broken");
    expect(file).toMatchObject({ profile: null, text: "version: 1\nname: [broken" });
    expect(file.error).toMatch(/isn't valid YAML/);
    expect(() => store.save("broken", { profile: team, digest: file.digest })).toThrow(
      expect.objectContaining({ code: "profile_unreadable" }),
    );
    expect(readFileSync(join(profiles, "broken.yaml"), "utf8")).toBe("version: 1\nname: [broken");
  });

  it("keeps the comments on the rules it replaces, and who may read the file", () => {
    writeFileSync(
      join(profiles, "team.yaml"),
      "version: 1\nname: Team\nallow: {} # filled in by the team lead\ntags: {}\n",
    );
    chmodSync(join(profiles, "team.yaml"), 0o600);
    const store = new ProfileStore(profiles);
    const saved = store.save("team", { profile: team, digest: store.file("team").digest });
    expect(saved.text).toContain("# filled in by the team lead");
    // Windows has no permission bits: the folder's access list applies there.
    if (process.platform !== "win32") {
      expect(statSync(join(profiles, "team.yaml")).mode & 0o777).toBe(0o600);
    }
    expect(saved.profile).toEqual(team);
  });
});

describe("deleting a profile", () => {
  const service = (active: string | null) => {
    const current = Settings.parse({ models: { profile: active } });
    return new ModelService({
      profilesDir: profiles,
      settings: { get: () => current, update: () => current },
      providers: () => [],
      connections: () => [],
    });
  };

  it("deletes a file, but not the one in use", () => {
    const models = service("team");
    models.saveProfile("team", { profile: team, create: true });
    models.saveProfile("other", { profile: BUILT_IN_PROFILE, create: true });
    expect(() => models.removeProfile("team")).toThrow(
      expect.objectContaining({ code: "profile_in_use" }),
    );
    models.removeProfile("other");
    expect(models.profiles().profiles.map((p) => p.name)).toEqual(["team"]);
  });

  it("refuses choosing a profile no file has, but never blocks moving away from one", () => {
    const models = service("gone");
    const current = Settings.parse({ models: { profile: "gone" } });
    expect(() => models.assertSettingsPatch(current, { models: { profile: "missing" } })).toThrow(
      expect.objectContaining({ code: "profile_not_found" }),
    );
    expect(() => models.assertSettingsPatch(current, { models: { profile: null } })).not.toThrow();
    expect(() =>
      models.assertSettingsPatch(current, { models: { profile: "gone" } }),
    ).not.toThrow();
    models.saveProfile("team", { profile: team, create: true });
    expect(() =>
      models.assertSettingsPatch(current, { models: { profile: "team" } }),
    ).not.toThrow();
  });

  it("removes a link itself, never the file it points to", () => {
    writeFileSync(join(dir, "elsewhere.yaml"), "version: 1\nname: X\n");
    symlinkSync(join(dir, "elsewhere.yaml"), join(profiles, "linked.yaml"));
    service(null).removeProfile("linked");
    expect(readFileSync(join(dir, "elsewhere.yaml"), "utf8")).toBe("version: 1\nname: X\n");
  });
});

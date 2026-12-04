import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { editionOutput, editionRepository, loadEdition } from "./edition-build.mjs";
import { changelogSection, sha256sums } from "./local-release.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const RUNNERS = { win32: "windows-latest", linux: "ubuntu-latest" };

/** Match a release tag to the shared source version before scheduling platform jobs. */
export async function editionReleasePlan(tag, version) {
  const match = /^(solo|enterprise)-v(\d+\.\d+\.\d+)$/.exec(tag);
  if (!match || match[2] !== version)
    throw new Error(`Invalid edition release tag "${tag}" for ${version}`);
  const edition = await loadEdition(match[1], null);
  const include = edition.platforms.map((platform) => {
    if (!RUNNERS[platform]) throw new Error(`No release runner for ${platform}`);
    return { platform, runner: RUNNERS[platform] };
  });
  return {
    edition: edition.id,
    name: edition.name,
    repository: editionRepository(edition),
    version,
    include,
  };
}

/** Exact x64 artifact names for the two hosted build targets. */
export function releaseAssetNames(plan, platform) {
  const name = `agent-rishi-${plan.edition}`;
  const version = plan.version;
  if (platform === "win32") {
    const installer = `${name}-setup-${version}.exe`;
    return [installer, `${installer}.blockmap`, "latest.yml"];
  }
  if (platform === "linux") {
    return [
      `${name}-${version}-x86_64.AppImage`,
      `${name.replaceAll("-", "_")}_${version}_amd64.deb`,
      "latest-linux.yml",
    ];
  }
  throw new Error(`Unknown release platform "${platform}"`);
}

function stageAssets(plan, platform, destination) {
  const files = releaseAssetNames(plan, platform);
  const source = join(ROOT, "apps/desktop", editionOutput({ id: plan.edition }, platform));
  mkdirSync(destination);
  for (const file of files) cpSync(join(source, file), join(destination, file));
  writeFileSync(join(destination, `SHA256SUMS-${platform}.txt`), sha256sums(destination, files));
}

export function collectEditionAssets(plan, downloads, destination) {
  mkdirSync(destination);
  for (const { platform } of plan.include) {
    const source = join(downloads, `edition-${platform}`);
    const files = releaseAssetNames(plan, platform);
    const sums = `SHA256SUMS-${platform}.txt`;
    const entries = readdirSync(source).sort();
    if (JSON.stringify(entries) !== JSON.stringify([...files, sums].sort())) {
      throw new Error(`Unexpected release assets for ${plan.edition} on ${platform}`);
    }
    if (readFileSync(join(source, sums), "utf8") !== sha256sums(source, files)) {
      throw new Error(`Checksum mismatch for ${plan.edition} on ${platform}`);
    }
    for (const file of [...files, sums]) cpSync(join(source, file), join(destination, file));
  }
}

async function main([command, tag, folder, destination]) {
  const version = JSON.parse(readFileSync(join(ROOT, "apps/cli/package.json"), "utf8")).version;
  const plan = await editionReleasePlan(tag, version);
  switch (command) {
    case "plan":
      console.log(JSON.stringify(plan));
      break;
    case "stage":
      if (!plan.include.some(({ platform }) => platform === process.platform)) {
        throw new Error(`${plan.edition} does not ship on ${process.platform}`);
      }
      stageAssets(plan, process.platform, folder);
      break;
    case "collect":
      collectEditionAssets(plan, folder, destination);
      writeFileSync(
        join(destination, "..", "edition-release-notes.md"),
        `${changelogSection(readFileSync(join(ROOT, "CHANGELOG.md"), "utf8"), version)}\n\n${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/commit/${process.env.GITHUB_SHA}\n`,
      );
      break;
    default:
      throw new Error("Expected plan, stage or collect");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

import { join } from "node:path";
import { tsImport } from "tsx/esm/api";

const sources = new Map([
  ["solo", "../../editions/solo/src/index.ts"],
  ["enterprise", "../../editions/enterprise/src/index.ts"],
]);

/** Load the edition at the build entry point, outside the Foundation. */
export async function loadEdition(id, platform = process.platform) {
  const source = sources.get(id);
  if (!source)
    throw new Error(`Unknown edition "${id}"; choose ${[...sources.keys()].join(" or ")}`);
  const { edition } = await tsImport(source, import.meta.url);
  if (edition.id !== id) throw new Error(`Edition source for "${id}" declares "${edition.id}"`);
  if (!edition.platforms.includes(platform)) {
    throw new Error(
      `${edition.name} does not ship on ${platform}; build on ${edition.platforms.join(" or ")}`,
    );
  }
  return edition;
}

export function editionOutput(edition, platform = process.platform) {
  return join("release-editions", edition.id, platform);
}

export function editionPackaging(config, edition, platform = process.platform) {
  const name = `agent-rishi-${edition.id}`;
  return {
    ...config,
    appId: `${config.appId}.${edition.id}`,
    productName: edition.name,
    directories: {
      ...config.directories,
      app: join(".stage", edition.id, platform, "app"),
      output: editionOutput(edition, platform),
    },
    // Edition previews have no feed or OS protocol registration.
    publish: null,
    protocols: [],
    win: { ...config.win, executableName: edition.name },
    nsis: {
      ...config.nsis,
      shortcutName: edition.name,
      artifactName: `${name}-setup-\${version}.\${ext}`,
    },
    linux: {
      ...config.linux,
      executableName: name,
      artifactName: `${name}-\${version}-\${arch}.\${ext}`,
    },
    deb: {
      ...config.deb,
      artifactName: `${name.replaceAll("-", "_")}_\${version}_\${arch}.\${ext}`,
    },
  };
}

export function editionInstallers(files, edition, platform = process.platform) {
  const extensions = platform === "win32" ? [".exe"] : [".AppImage", ".deb"];
  return extensions.flatMap((extension) => {
    const installers = files.filter((file) => file.endsWith(extension)).sort();
    if (!installers.length)
      throw new Error(`No ${extension} installer was built for ${edition.name}`);
    return installers;
  });
}

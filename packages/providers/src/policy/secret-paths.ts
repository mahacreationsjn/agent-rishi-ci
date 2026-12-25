import { isLoginFileName, LOGIN_FILE_NAMES } from "./login-names";
import { WILDCARD, wildcardPattern } from "./wildcard";

/** Files that commonly hold credentials, by name (§11.2). */

const SECRET_BASENAMES = new Set([
  ".env",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".git-credentials",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "credentials",
  ".envrc",
  ".pgpass",
  ".vault-token",
  "credentials.json",
  "credentials.toml",
  "credentials.tfrc.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "service-account.json",
]);
const SAFE_ENV_SUFFIXES = [".example", ".sample", ".template", ".dist", ".defaults"];
const SECRET_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".keystore", ".jks"];

/** Names of secret files a wildcard is tried against. */
const SECRET_EXAMPLES = [
  // Not every `*.toml` is Cargo's logins.
  ...[...SECRET_BASENAMES].filter((name) => !/^credentials\.t/.test(name)),
  ".env.local",
  ".env.production",
  "prod.env",
  ...SECRET_EXTENSIONS.map((ext) => `server${ext}`),
  ...LOGIN_FILE_NAMES.filter((name) => !name.startsWith("antigravity")),
];

/**
 * True when a file name with a wildcard (`.en?`, `id_*`, `*.pem`) could be a secret file's. A
 * name of wildcards only (`*`) names no file in particular, and, as in a shell, a wildcard at the
 * start doesn't match a leading dot.
 */
function couldNameSecret(base: string): boolean {
  if (!/[^*?[\]]/.test(base)) return false;
  const pattern = wildcardPattern(base, true);
  if (!pattern) return true;
  return SECRET_EXAMPLES.some(
    (name) => !(name.startsWith(".") && !base.startsWith(".")) && pattern.test(name),
  );
}

/** A process's environment on Linux: `/proc/self/environ`, `/proc/1/environ`, a thread's. */
const PROC_ENVIRON = /^\/proc\/[^/]+\/(task\/[^/]+\/)?environ$/;

/**
 * True for files that commonly hold credentials (`.env`, SSH keys, `.npmrc`, `*.pem`, ...),
 * a process's environment (`/proc/self/environ`) and the agent CLIs' own login files by name
 * (`./login-names`: `~/.codex/auth.json`, `.credentials.json`, ...).
 */
export function isSecretPath(target: string): boolean {
  const normalized = target
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/\\/g, "/")
    .replace(/(?<=.)\/{2,}/g, "/")
    // Windows opens the same file for a name with a dot or a stream after it.
    .replace(/(?<=[^/.])(?:\.+|::\$?\w+)$/, "")
    .replace(/(?<=.)\/$/, "");
  const base = normalized.split("/").pop()?.toLowerCase() ?? "";
  if (!base) return false;
  if (WILDCARD.test(base) && couldNameSecret(base)) return true;
  if (PROC_ENVIRON.test(normalized)) return true;
  if (base === ".env" || base.startsWith(".env.")) {
    return !SAFE_ENV_SUFFIXES.some((s) => base.endsWith(s));
  }
  if (base.endsWith(".env") && base !== ".env") {
    // `process.env`, `import.meta.env`, `Deno.env` and `Bun.env` are code, not files.
    if (/^(process|deno|bun|(.+\.)?meta)\.env$/.test(base)) return false;
    return !base.includes("example");
  }
  if (SECRET_BASENAMES.has(base)) return true;
  if (SECRET_EXTENSIONS.some((ext) => base.endsWith(ext))) return true;
  if (isLoginFileName(normalized)) return true;
  if (/(^|\/)\.config\/gh\/hosts\.ya?ml$/i.test(normalized)) return true;
  return (
    /(^|\/)(\.(ssh|aws|gnupg|docker|kube|azure)|\.config\/gcloud)(\/|$)/i.test(normalized) &&
    !base.endsWith(".pub")
  );
}

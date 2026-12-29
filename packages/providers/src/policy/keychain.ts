import type { RiskAssessment } from "./assessment";
import { binName, unwrap } from "./command-words";
import { loginRisk } from "./provider-logins";
import type { SimpleCommand } from "./shell";

/**
 * Commands that read the OS keychain, where Agent Rishi keeps the owner's API keys (§15) and other
 * programs their sign-ins. On macOS and Linux a program of the same user may get them without a
 * prompt, so each of these asks at every level. A script that is a file isn't read for this:
 * `docs/security.md` says what that leaves.
 */

/** `security`'s commands that only look at certificates, or at which keychains there are. */
const HARMLESS = new Set(["find-certificate", "find-identity", "verify-cert", "help", "error"]);
/** `secret-tool`'s that show a secret. */
const SHOWS = new Set(["lookup", "search"]);
/** `keyctl`'s that print a key from the Linux kernel's keyring; the others show names and ids. */
const PRINTS = new Set(["print", "pipe", "read"]);
/** Libraries and calls that read a keychain, in an interpreter's one-liner. */
const IN_CODE =
  /\bkeyring\b|\bkeyutils\b|\bkeytar\b|\bsecretstorage\b|\bCredRead|\bCredEnumerate|\bPasswordVault\b|\bSecItemCopyMatching\b|\bSecKeychain|org\.freedesktop\.secrets/i;
/** Options that hand an interpreter its code. */
const CODE = /^(?:-[a-z]*[cep]|--eval|--print|-command|-encodedcommand)$/i;
/** PowerShell's, from the modules people install for it. */
const CMDLETS = /^(?:get-storedcredential|get-secret|get-vaultcredential)$/;

const ASKS = loginRisk("Reads saved passwords and keys from the system's keychain");

export function keychainCommand(cmd: SimpleCommand): RiskAssessment | undefined {
  const { tokens } = unwrap(cmd.words);
  const bin = binName(tokens[0]);
  const args = tokens.slice(1);
  const first = args.find((a) => !a.startsWith("-"))?.toLowerCase();
  switch (bin) {
    case "security":
      // Without a command it reads them from its input (`-i`).
      return (first === undefined && args.length > 0) || (first && !HARMLESS.has(first))
        ? ASKS
        : undefined;
    case "secret-tool":
      return first && SHOWS.has(first) ? ASKS : undefined;
    case "keyctl":
      return first && PRINTS.has(first) ? ASKS : undefined;
    case "keyring":
      return first === "get" ? ASKS : undefined;
    default:
  }
  if (CMDLETS.test(bin)) return ASKS;
  const module = args.indexOf("-m");
  if (module >= 0 && args[module + 1] === "keyring") return ASKS;
  const code = args.findIndex((a) => CODE.test(a));
  return code >= 0 && args.slice(code + 1).some((a) => IN_CODE.test(a)) ? ASKS : undefined;
}

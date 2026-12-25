import { binName } from "./command-words";
import type { SimpleCommand } from "./shell-builder";

/**
 * PowerShell aliases a command line makes and then uses (§11.2): `Set-Alias q Remove-Item; q x`.
 * A command that starts with one is judged by the name it stands for.
 */
const MAKES = new Set(["set-alias", "sal", "new-alias", "nal"]);

/** `list`, its commands' aliases replaced by what they stand for, inside blocks too. */
export function resolveAliases(
  list: SimpleCommand[],
  known: Map<string, string> = new Map(),
): SimpleCommand[] {
  return list.map((cmd) => {
    const [first = "", ...args] = cmd.words;
    if (MAKES.has(binName(first))) {
      const [name, value] = given(args);
      if (name && value) known.set(name.toLowerCase(), value);
      return cmd;
    }
    const meaning = known.get(first.toLowerCase());
    if (known.size === 0) return cmd;
    const inner = (lists: SimpleCommand[][]) => lists.map((l) => resolveAliases(l, known));
    return {
      ...cmd,
      words: meaning === undefined ? cmd.words : [meaning, ...args],
      nested: inner(cmd.nested),
      ...(cmd.blocks ? { blocks: inner(cmd.blocks) } : {}),
    };
  });
}

/** The name and value of `Set-Alias [-Name] q [-Value] Remove-Item`. */
function given(args: string[]): [string | undefined, string | undefined] {
  let name: string | undefined;
  let value: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const param = /^-([a-z]+)(?::(.*))?$/i.exec(args[i] as string);
    const full = param?.[1]?.toLowerCase();
    if (full === undefined) rest.push(args[i] as string);
    else if ("name".startsWith(full)) name = param?.[2] ?? args[++i];
    else if ("value".startsWith(full)) value = param?.[2] ?? args[++i];
    else if (/^(description|option|scope)/.test(full) && param?.[2] === undefined) i += 1;
  }
  name ??= rest.shift();
  return [name, value ?? rest.shift()];
}

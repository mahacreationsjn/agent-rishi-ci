import type { Exec } from "./exec";

/** The user's git name and email on this machine, for commits made in sandboxes. */
export async function gitIdentity(
  exec: Exec,
): Promise<{ name: string | null; email: string | null }> {
  const read = async (key: string) => {
    const result = await exec("git", ["config", "--get", key], { timeoutMs: 5_000 });
    return result.code === 0 ? result.stdout.trim() || null : null;
  };
  return { name: await read("user.name"), email: await read("user.email") };
}

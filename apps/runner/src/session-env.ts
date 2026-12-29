import { type SessionOptions, sortValues, VAULT_VALUE_MIN } from "@agent-rishi/contracts";

/**
 * Options an agent session is opened with (§4.2): the server's, with `CI=true` in its
 * environment. An agent's shell has no terminal, so a command that asks a question waits
 * forever, such as pnpm's "The modules directory will be removed and reinstalled from scratch.
 * Proceed?". `CI=true` is what pnpm, and most other tools, read to never ask. A `CI` the user's
 * own environment (`base`) sets is kept, so `CI=false` opts out, and a value the server passes in
 * `SessionOptions.env` wins over both. Every provider applies `SessionOptions.env` to the agent
 * process, so this holds for all of them.
 *
 * A project can turn this off (`SessionOptions.ciEnv: false`, from `Project.agentCiEnv`) when
 * `CI=true` gets in its tools' way: the options are then passed on unchanged, with no `CI` added.
 */
export function agentSessionOptions(
  opts: SessionOptions,
  base: NodeJS.ProcessEnv = process.env,
): SessionOptions {
  if (opts.ciEnv === false) return opts;
  return { ...opts, env: { CI: base.CI || "true", ...opts.env } };
}

/**
 * What sessions were given from the Vault: their connections' keys and their environment secrets
 * (the only variables the server sends). The runner hides them in everything a session emits,
 * before it is written to the journal, until it stops: an agent opened again without a secret may
 * still have it in its conversation, and repeat it.
 */
export class GivenSecrets {
  private readonly all = new Set<string>();

  /** Add a session's own; every one given so far, longest first. */
  add(opts: SessionOptions): string[] {
    for (const value of Object.values(opts.env ?? {}))
      if (value.length >= VAULT_VALUE_MIN) this.all.add(value);
    if (opts.apiConnection?.key) this.all.add(opts.apiConnection.key);
    return sortValues(this.all);
  }
}

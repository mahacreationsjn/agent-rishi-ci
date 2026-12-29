import { envSecretWithheld, type VaultStatus } from "@agent-rishi/contracts";

const TITLES = {
  ready: "The Vault's key isn't kept safe",
  locked: "The Vault is locked",
  unavailable: "The Vault is unavailable",
};

/** Why the Vault can't be used, or what is about to go wrong with it; nothing while all is well. */
export function VaultNotice({ status }: { status: VaultStatus }) {
  if (status.state === "ready" && !status.reason) return null;
  return (
    <div
      className="px-4 py-3.5 text-[13px] text-status-waiting"
      role="alert"
      data-testid="vault-status"
    >
      <div className="font-medium">{TITLES[status.state]}</div>
      <div className="mt-0.5 text-2xs leading-relaxed">{status.reason}</div>
    </div>
  );
}

/** Where an environment secret goes, and which sessions never get it. */
export function EnvSecretUse({ name }: { name: string }) {
  const never = envSecretWithheld(name, null);
  return (
    <p className="text-2xs leading-relaxed text-muted-foreground">
      {never ? (
        `No session is given ${name}: ${never}.`
      ) : (
        <>
          Set as <code>{name}</code> in the sessions a grant covers, on this computer only. The
          commands an agent runs there can read it, so grant it only where it is needed. An agent
          whose CLI would sign in with it isn't given it.
        </>
      )}
    </p>
  );
}

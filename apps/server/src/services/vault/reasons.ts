/** Why a Vault with items opens, and takes no new ones, while its key is only in memory. */
export const NOT_KEPT =
  "The Vault's key is only in this computer's memory, so these secrets are lost when this computer restarts. Install and unlock a Secret Service keyring (GNOME Keyring or KWallet) and restart Agent Rishi before that: it moves the key there. Until then no new value is saved.";

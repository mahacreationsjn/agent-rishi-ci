/** Why there is no Vault without a keychain that keeps its key. */
export const NO_KEYCHAIN =
  "There is no OS keychain to keep the Vault's key in, so the Vault can't keep anything. On Linux, install and unlock a Secret Service keyring (GNOME Keyring or KWallet), then restart Agent Rishi.";

/** Why a Vault with items opens, and takes no new ones, while its key is only in memory. */
export const NOT_KEPT =
  "The Vault's key is only in this computer's memory, so these secrets are lost when this computer restarts. Install and unlock a Secret Service keyring (GNOME Keyring or KWallet) and restart Agent Rishi before that: it moves the key there. Until then no new value is saved.";

/**
 * How long the server's start waits for the keychain. A locked one may ask the user first (macOS and
 * Linux show a window for it), which can take for ever when nobody is at the computer.
 */
export const KEY_WAIT_MS = 5_000;

/**
 * `read`, given up after `ms`. When it answers after all, `late` is called: the user answered the
 * keychain's question in the meantime.
 */
export function soon<T>(read: Promise<T>, late: () => void, ms = KEY_WAIT_MS): Promise<T> {
  let given = false;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      given = true;
      reject(
        new Error(
          "it hasn't answered yet. Is it locked? Answer its question, or unlock it and start Agent Rishi again",
        ),
      );
    }, ms);
    read.then(
      (value) => {
        clearTimeout(timer);
        if (given) late();
        else resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

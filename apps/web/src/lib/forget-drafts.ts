import { useComposerStore } from "@/stores/composer";
import { useConnectionStore } from "@/stores/connection";
import { useNewSessionStore } from "@/stores/new-session";

/**
 * Forget what was written and not sent, here and in the browser's storage: this browser is signed
 * out, or its device was, and somebody else may open it next.
 */
function forgetDrafts(): void {
  useComposerStore.setState({ drafts: {}, options: {} });
  useComposerStore.persist.clearStorage();
  useNewSessionStore.setState({ drafts: {} });
  useNewSessionStore.persist.clearStorage();
}

let watching = false;

/** Do so whenever a request finds that this browser isn't signed in any more. */
export function forgetDraftsOnSignOut(): void {
  if (watching) return;
  watching = true;
  useConnectionStore.subscribe(({ auth }, before) => {
    if (auth !== before.auth && (auth === "signin" || auth === "unauthorized")) forgetDrafts();
  });
}

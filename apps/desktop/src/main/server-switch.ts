import { isDeepStrictEqual } from "node:util";
import type { ServerConnection } from "@agent-rishi/contracts";
import { launchUrl } from "./connection";
import type { ServerConnectionRegistryStore } from "./server-registry";
import type { SshTunnelManager } from "./ssh-tunnel";

export interface SwitchResult {
  ok: boolean;
  activeConnectionId: string;
  error: string | null;
}

export interface ServerSwitchDeps {
  registry: ServerConnectionRegistryStore;
  tunnels: Pick<SshTunnelManager, "start" | "stop" | "keepOnly">;
  /** Watch this server's status from now on, and no other one's. */
  watch: (server: { url: string; token: string; port?: number }) => void;
  /** Show this computer's own server, at a deep link's route if one waits. */
  showLocal: () => Promise<void>;
  /** Load another server's UI. */
  load: (url: string) => Promise<void>;
  /** Forget this computer's cookies for 127.0.0.1: the browser shows them to every port. */
  forgetLocalCookies: () => Promise<void>;
  /** The saved servers, or which one is shown, changed. */
  changed: () => void;
}

/** Where a saved server's credential goes: it is only for the server that was looked at. */
const addressOf = (c: ServerConnection) => [c.kind, c.url, c.ssh, c.wsl];

/**
 * Which server the window shows: this computer's own, or a saved one. One switch at a time. The
 * server shown keeps its tunnel and its watch until the next one has answered and proved itself, so
 * a switch that fails changes nothing.
 */
export class ServerSwitch {
  private queue: Promise<unknown> = Promise.resolve();
  private asked = 0;
  private current = "local";

  constructor(private readonly deps: ServerSwitchDeps) {}

  /** The server the window shows. */
  get shown(): string {
    return this.current;
  }

  /** Show a saved server. Of several asked for while one is under way, only the last is done. */
  switchTo(id: string): Promise<SwitchResult> {
    const mine = ++this.asked;
    const run = this.queue.then(() =>
      mine === this.asked ? this.run(id) : this.refused("Another server was chosen meanwhile"),
    );
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** The window shows this computer's own server again, for a reason of its own. */
  home(): void {
    if (this.current === "local") return;
    this.current = "local";
    this.deps.registry.setActive("local");
    this.deps.tunnels.keepOnly(null);
  }

  /** An open tunnel dropped: if the window still shows its server, go back to this computer's own. */
  dropped(id: string): void {
    this.queue = this.queue
      .then(() => (this.current === id ? this.local() : undefined))
      .catch(() => undefined);
  }

  /** Once every switch asked for so far is over. */
  async settled(): Promise<void> {
    await this.queue;
  }

  private refused(error: string): SwitchResult {
    const activeConnectionId = this.deps.registry.list().activeConnectionId ?? "local";
    return { ok: false, activeConnectionId, error };
  }

  private async run(id: string): Promise<SwitchResult> {
    const { registry, tunnels } = this.deps;
    const target = registry.get(id);
    if (!target) return this.refused(`Unknown server "${id}"`);
    if (target.kind === "local") {
      await this.local();
      return { ok: true, activeConnectionId: "local", error: null };
    }

    let url: string | null;
    let port: number | undefined;
    if (target.kind === "ssh") {
      if (!target.ssh) return this.refused("SSH config is missing");
      port = target.ssh.remotePort;
      try {
        url = (await tunnels.start(id, target.ssh)).localUrl;
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        registry.markDisconnected(id, why);
        this.deps.changed();
        return this.refused(why);
      }
    } else {
      url =
        target.kind === "wsl" && target.wsl
          ? `http://127.0.0.1:${target.wsl.remotePort}`
          : target.url;
    }
    const probe = await registry.test(id, url ?? undefined);
    this.deps.changed();
    const now = registry.get(id);
    const failed = !probe.ok
      ? probe.error
      : !url
        ? "Server URL is missing"
        : now && isDeepStrictEqual(addressOf(now), addressOf(target))
          ? null
          : "The server's address was changed while it was being connected. Try again";
    if (failed !== null || !url) {
      if (this.current !== id) tunnels.stop(id);
      return this.refused(failed ?? "The server can't be reached");
    }

    const token = registry.getCredential(id) ?? "";
    this.current = id;
    this.deps.watch({ url, token, ...(port ? { port } : {}) });
    tunnels.keepOnly(id);
    try {
      await this.deps.forgetLocalCookies();
      await this.deps.load(token ? launchUrl({ url, token }, "/") : url);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      registry.markDisconnected(id, why);
      await this.local();
      return this.refused(why);
    }
    registry.setActive(id);
    this.deps.changed();
    return { ok: true, activeConnectionId: id, error: null };
  }

  private async local(): Promise<void> {
    this.current = "local";
    this.deps.registry.setActive("local");
    await this.deps.forgetLocalCookies();
    // Its own watch takes the place of the other server's before that one's tunnel goes.
    await this.deps.showLocal();
    this.deps.tunnels.keepOnly(null);
    this.deps.changed();
  }
}

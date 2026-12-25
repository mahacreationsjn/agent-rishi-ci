import type { Server as HttpServer } from "node:http";
import { createServer, isIPv4, type Server, type Socket } from "node:net";
import { isLoopbackAddress } from "./addresses";

/**
 * Sockets that carried a request through a trusted proxy's host. Their peer is 127.0.0.1, so
 * "drop remote connections" (sign-out, network off) has to close these too.
 */
export const proxiedSockets = new WeakSet<object>();

export type BindHost = "127.0.0.1" | "0.0.0.0";

/** How often the computer's addresses are looked at while it answers on them. */
const ADDRESSES_MS = 15_000;

/**
 * The TCP listeners in front of the HTTP server (§15.1). The HTTP server (with its WebSocket
 * upgrade handling) never listens itself: these accept connections and hand them over. The one on
 * `127.0.0.1` stays open for the server's whole life: were it closed for a moment, another program
 * could take the port, and the browser would hand it the install token. Answering on the network
 * adds one for each of the computer's other addresses, and turning that off closes them. Open
 * connections, including the UI's WebSockets, carry on, and the runner is untouched.
 */
export class HttpListener {
  private local: Server | undefined;
  private readonly others = new Map<string, Server>();
  private timer: NodeJS.Timeout | undefined;
  private readonly sockets = new Set<Socket>();
  private boundHost: BindHost = "127.0.0.1";
  private boundPort = 0;

  constructor(
    private readonly http: HttpServer,
    /** The computer's addresses on the network, IPv4 (`NetworkAccess` sets it). */
    public networkAddresses: () => readonly string[] = () => [],
  ) {}

  /** `0.0.0.0`: on the network too. */
  get host(): BindHost {
    return this.boundHost;
  }

  get port(): number {
    return this.boundPort;
  }

  /** Bind for the first time (`port` 0 picks a free port); resolves with the port. */
  async listen(port: number, host: BindHost): Promise<number> {
    this.local = await this.bind(port, "127.0.0.1");
    const address = this.local.address();
    this.boundPort = typeof address === "object" && address ? address.port : port;
    await this.rebind(host);
    return this.boundPort;
  }

  private rebinding: Promise<unknown> = Promise.resolve();

  /** Answer on the network (`0.0.0.0`) or on this computer only. Changes run one at a time. */
  rebind(host: BindHost): Promise<void> {
    return this.serial(async () => {
      if (host === "127.0.0.1") {
        this.boundHost = host;
        clearInterval(this.timer);
        for (const [address, server] of this.others) this.drop(address, server);
        return;
      }
      await this.follow(true);
      this.boundHost = host;
      clearInterval(this.timer);
      this.timer = setInterval(() => {
        void this.serial(async () => {
          if (this.boundHost === "0.0.0.0" && this.local) await this.follow(false);
        }).catch(() => undefined);
      }, ADDRESSES_MS);
      this.timer.unref();
    });
  }

  private serial(task: () => Promise<void>): Promise<void> {
    const run = this.rebinding.then(task);
    this.rebinding = run.catch(() => {});
    return run;
  }

  /**
   * Have a listener on each address the computer has now. An address that went meanwhile is no
   * failure; one another program holds the port on is, when `strict`.
   */
  private async follow(strict: boolean): Promise<void> {
    const wanted = new Set(
      this.networkAddresses().filter((a) => isIPv4(a) && !isLoopbackAddress(a)),
    );
    for (const [address, server] of this.others) {
      if (!wanted.has(address)) this.drop(address, server);
    }
    const failures: unknown[] = [];
    for (const address of wanted) {
      if (this.others.has(address)) continue;
      try {
        this.others.set(address, await this.bind(this.boundPort, address));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EADDRNOTAVAIL") failures.push(error);
      }
    }
    if (!strict || failures.length === 0) return;
    for (const [address, server] of this.others) this.drop(address, server);
    throw failures[0];
  }

  private drop(address: string, server: Server): void {
    this.others.delete(address);
    server.close();
  }

  /** Close every connection that did not come from this machine, or came through the trusted proxy (sign-outs, network off). */
  dropRemote(): number {
    let dropped = 0;
    for (const socket of this.sockets) {
      if (!isLoopbackAddress(socket.remoteAddress) || proxiedSockets.has(socket)) {
        socket.destroy();
        dropped++;
      }
    }
    return dropped;
  }

  /** Stop listening and close every connection. */
  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.rebinding;
    const servers = [...(this.local ? [this.local] : []), ...this.others.values()];
    this.local = undefined;
    this.others.clear();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await Promise.all(
      servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
  }

  private bind(port: number, host: string): Promise<Server> {
    return new Promise((resolve, reject) => {
      const server = createServer((socket) => {
        this.sockets.add(socket);
        // For its whole life: a reset nobody listens to would end the process.
        socket.on("error", () => undefined);
        socket.once("close", () => this.sockets.delete(socket));
        this.http.emit("connection", socket);
      });
      server.once("error", reject);
      server.listen({ port, host, exclusive: true }, () => {
        server.off("error", reject);
        resolve(server);
      });
    });
  }
}

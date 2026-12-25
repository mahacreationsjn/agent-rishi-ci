import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { badRequest } from "../errors";
import { normalizeCloneUrl } from "./detect";

/** Addresses that aren't on the public internet. */
const PRIVATE = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const) {
  PRIVATE.addSubnet(net, bits, "ipv4");
}
for (const [net, bits] of [
  ["::", 127],
  ["64:ff9b::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  PRIVATE.addSubnet(net, bits, "ipv6");
}

function isPrivate(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) return PRIVATE.check(mapped, "ipv4");
  return PRIVATE.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
}

/**
 * A clone URL an agent gave, once it names a server on the public internet over https or ssh. The
 * user's own requests may clone from anywhere; an agent's could reach what only this computer can:
 * a file, a router, a service on the local network.
 */
export async function publicCloneUrl(
  given: string,
  resolve: (host: string) => Promise<string[]> = async (host) =>
    (await lookup(host, { all: true })).map((a) => a.address),
): Promise<string> {
  const { url } = normalizeCloneUrl(given);
  const scp = /^git@([\w.-]+):/i.exec(url)?.[1];
  const parsed = scp ? null : new URL(url);
  if (parsed && parsed.protocol !== "https:" && parsed.protocol !== "ssh:") {
    throw badRequest(
      "An agent can clone only from an https or ssh address. The user can add this one in the app.",
      "clone_not_public",
    );
  }
  const host = (scp ?? parsed?.hostname ?? "").replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : await resolve(host).catch(() => []);
  if (addresses.length === 0 || addresses.some(isPrivate)) {
    throw badRequest(
      `An agent can clone only from a server on the public internet, and ${host || "this address"} isn't one. The user can add it in the app.`,
      "clone_not_public",
    );
  }
  return url;
}

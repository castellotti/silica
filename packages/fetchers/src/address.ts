// The address half of the SSRF guard: which resolved IP addresses a fetcher may connect to, and a
// resolver that refuses a host when any of its addresses is not public.

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { FetchFailure } from "@castellotti/core";
import { failure } from "./common.ts";

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Resolves a host name to all of its addresses. */
export type Resolver = (host: string) => Promise<ResolvedAddress[]>;

/** Whether a fetcher may connect to an address. */
export type AddressPolicy = (address: string) => boolean;

/** How a network fetcher resolves host names and which addresses it may connect to. */
export interface AddressOptions {
  /** Host name resolver. Default: the system resolver. */
  resolve?: Resolver;
  /** Which resolved addresses may be connected to. Default: public addresses only. */
  addressAllowed?: AddressPolicy;
}

/** The system resolver (`getaddrinfo`), returning every address. */
export const systemResolver: Resolver = async (host) => {
  const all = await dnsLookup(host, { all: true, verbatim: true });
  return all.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
};

/**
 * IPv4 ranges that are not publicly routable or that reach the local machine, its network or a
 * cloud metadata service: "this network", private, shared (CGNAT), loopback, link-local (which
 * holds the 169.254.169.254 metadata address), IETF protocol assignments, documentation,
 * benchmarking, 6to4 relay, multicast, reserved and broadcast.
 */
const BLOCKED_V4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

/**
 * IPv6 ranges refused inside global unicast (2000::/3, the only range allowed at all): IETF
 * protocol assignments (including Teredo), documentation (2001:db8::/32 and 3fff::/20), and 6to4,
 * which embeds an IPv4 address and is checked against the IPv4 list instead.
 */
const BLOCKED_V6_GLOBAL: ReadonlyArray<readonly [string, number]> = [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["3fff::", 20],
];

const BLOCKED_V4_PARSED = BLOCKED_V4.map(([a, bits]) => [parseV4(a) as number, bits] as const);
const BLOCKED_V6_PARSED = BLOCKED_V6_GLOBAL.map(
  ([a, bits]) => [parseV6(a) as number[], bits] as const,
);

/**
 * Whether an address is publicly routable. IPv4-mapped (`::ffff:a.b.c.d`), IPv4-compatible,
 * NAT64 (`64:ff9b::/96`) and 6to4 (`2002::/16`) addresses are judged by the IPv4 address they
 * carry. Anything that does not parse is refused.
 */
export const isPublicAddress: AddressPolicy = (address) => {
  const kind = isIP(address);
  if (kind === 4) {
    const v4 = parseV4(address);
    return v4 !== undefined && isPublicV4(v4);
  }
  if (kind !== 6) return false;
  const v6 = parseV6(address.replace(/%.*$/, ""));
  if (v6 === undefined) return false;
  const embedded = embeddedV4(v6);
  if (embedded !== undefined) return isPublicV4(embedded);
  if ((v6[0] as number) >> 13 !== 0b001) return false; // outside 2000::/3
  return !BLOCKED_V6_PARSED.some(([net, bits]) => v6InNet(v6, net, bits));
};

function isPublicV4(v4: number): boolean {
  return !BLOCKED_V4_PARSED.some(([net, bits]) => v4 >>> (32 - bits) === net >>> (32 - bits));
}

/** The IPv4 address carried by an IPv4-mapped, IPv4-compatible, NAT64 or 6to4 address. */
function embeddedV4(v6: readonly number[]): number | undefined {
  const tail = (((v6[6] as number) << 16) | (v6[7] as number)) >>> 0;
  const zeros = (from: number, to: number) => v6.slice(from, to).every((h) => h === 0);
  if (zeros(0, 5) && (v6[5] === 0xffff || v6[5] === 0)) {
    // ::ffff:a.b.c.d and the deprecated ::a.b.c.d. `::` and `::1` land here too, as 0.0.0.0 and
    // 0.0.0.1, which the IPv4 list refuses.
    return tail;
  }
  if (v6[0] === 0x64 && v6[1] === 0xff9b && zeros(2, 6)) return tail; // 64:ff9b::/96
  if (v6[0] === 0x2002) return (((v6[1] as number) << 16) | (v6[2] as number)) >>> 0;
  return undefined;
}

function v6InNet(v6: readonly number[], net: readonly number[], bits: number): boolean {
  for (let i = 0; i < 8 && bits > 0; i++, bits -= 16) {
    const mask = bits >= 16 ? 0xffff : (0xffff << (16 - bits)) & 0xffff;
    if (((v6[i] as number) & mask) !== ((net[i] as number) & mask)) return false;
  }
  return true;
}

/** Dotted-quad IPv4 as an unsigned 32-bit number. Callers have checked it with `isIP`. */
function parseV4(text: string): number | undefined {
  const parts = text.split(".");
  if (parts.length !== 4) return undefined;
  let n = 0;
  for (const p of parts) {
    if (!/^[0-9]{1,3}$/.test(p) || Number(p) > 255) return undefined;
    n = n * 256 + Number(p);
  }
  return n;
}

/** IPv6 (with `::` and an optional dotted-quad tail) as eight 16-bit groups. */
function parseV6(text: string): number[] | undefined {
  let groups = text;
  const lastColon = groups.lastIndexOf(":");
  if (groups.slice(lastColon + 1).includes(".")) {
    // Rewrite a dotted-quad tail as two hex groups.
    const v4 = parseV4(groups.slice(lastColon + 1));
    if (v4 === undefined) return undefined;
    groups = `${groups.slice(0, lastColon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = groups.split("::");
  if (halves.length > 2) return undefined;
  const read = (s: string) => (s === "" ? [] : s.split(":"));
  const head = read(halves[0] ?? "");
  const rest = halves.length === 2 ? read(halves[1] ?? "") : [];
  const given = head.length + rest.length;
  if (halves.length === 1 ? given !== 8 : given > 7) return undefined;
  const all =
    halves.length === 2 ? [...head, ...new Array<string>(8 - given).fill("0"), ...rest] : head;
  const out: number[] = [];
  for (const g of all) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return undefined;
    out.push(Number.parseInt(g, 16));
  }
  return out;
}

/**
 * Resolves `host` and returns one address to connect to. Refuses the host if any of its addresses
 * fails the policy, so a name with one public and one private address cannot be used to reach the
 * private one.
 */
export async function resolvePublic(
  host: string,
  options: AddressOptions,
): Promise<{ ok: true; address: ResolvedAddress } | FetchFailure> {
  const { resolve = systemResolver, addressAllowed = isPublicAddress } = options;
  let addresses: ResolvedAddress[];
  try {
    addresses = await resolve(host);
  } catch {
    addresses = [];
  }
  const first = addresses[0];
  if (first === undefined) return failure("unreachable", `the host ${host} did not resolve`);
  if (!addresses.every((a) => addressAllowed(a.address))) {
    return failure("not-allowed", `the host ${host} resolves to an address that is not public`);
  }
  return { ok: true, address: first };
}

import { describe, expect, it } from "vitest";
import { isPublicAddress, resolvePublic } from "../src/address.ts";

describe("isPublicAddress", () => {
  it.each([
    "93.184.215.14",
    "8.8.8.8",
    "1.1.1.1",
    "100.63.255.255",
    "100.128.0.0",
    "172.15.255.255",
    "172.32.0.0",
    "192.169.0.1",
    "223.255.255.255",
    "2606:2800:21f:cb07:6820:80da:af6b:8b2c",
    "2a00:1450:4001:82a::200e",
    "2001:4860:4860::8888",
    "::ffff:8.8.8.8",
    "64:ff9b::808:808",
    "2002:808:808::1",
  ])("allows the public address %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each([
    ["this network", "0.0.0.0"],
    ["this network", "0.1.2.3"],
    ["private 10/8", "10.0.0.1"],
    ["shared CGNAT", "100.64.0.1"],
    ["shared CGNAT, top", "100.127.255.255"],
    ["loopback", "127.0.0.1"],
    ["loopback, other", "127.255.0.9"],
    ["link-local", "169.254.0.1"],
    ["cloud metadata", "169.254.169.254"],
    ["private 172.16/12", "172.16.0.1"],
    ["private 172.16/12, top", "172.31.255.255"],
    ["IETF protocol", "192.0.0.8"],
    ["documentation", "192.0.2.1"],
    ["6to4 relay", "192.88.99.1"],
    ["private 192.168/16", "192.168.1.1"],
    ["benchmarking", "198.18.0.1"],
    ["benchmarking, top", "198.19.255.255"],
    ["documentation 2", "198.51.100.7"],
    ["documentation 3", "203.0.113.9"],
    ["multicast", "224.0.0.1"],
    ["multicast, top", "239.255.255.255"],
    ["reserved", "240.0.0.1"],
    ["broadcast", "255.255.255.255"],
    ["unspecified", "::"],
    ["loopback", "::1"],
    ["IPv4-mapped loopback", "::ffff:127.0.0.1"],
    ["IPv4-mapped private, hex form", "::ffff:a00:1"],
    ["IPv4-mapped metadata", "::ffff:169.254.169.254"],
    ["IPv4-compatible private", "::10.0.0.1"],
    ["NAT64 of loopback", "64:ff9b::127.0.0.1"],
    ["NAT64 local-use prefix", "64:ff9b:1::1"],
    ["6to4 of private", "2002:a00:1::1"],
    ["6to4 of loopback", "2002:7f00:1::"],
    ["unique local", "fc00::1"],
    ["unique local, AWS metadata", "fd00:ec2::254"],
    ["link-local", "fe80::1"],
    ["link-local with zone", "fe80::1%en0"],
    ["site-local", "fec0::1"],
    ["multicast", "ff02::1"],
    ["discard-only", "100::1"],
    ["Teredo", "2001:0:4136:e378:8000:63bf:3fff:fdd2"],
    ["IETF protocol", "2001:2::1"],
    ["documentation", "2001:db8::1"],
    ["documentation 2", "3fff::1"],
    ["outside global unicast", "4000::1"],
    ["not an address", "example.com"],
    ["not an address", "1.2.3"],
    ["not an address", ""],
  ])("refuses %s (%s)", (_label, address) => {
    expect(isPublicAddress(address)).toBe(false);
  });
});

describe("resolvePublic", () => {
  const allow = isPublicAddress;

  it("returns the first address when every address is public", async () => {
    const result = await resolvePublic("example.com", {
      resolve: async () => [
        { address: "93.184.215.14", family: 4 },
        { address: "2606:2800:21f:cb07:6820:80da:af6b:8b2c", family: 6 },
      ],
      addressAllowed: allow,
    });
    expect(result).toEqual({ ok: true, address: { address: "93.184.215.14", family: 4 } });
  });

  it("refuses a host when any one of its addresses is private", async () => {
    const result = await resolvePublic("example.com", {
      resolve: async () => [
        { address: "93.184.215.14", family: 4 },
        { address: "10.0.0.5", family: 4 },
      ],
      addressAllowed: allow,
    });
    expect(result).toMatchObject({ ok: false, reason: "not-allowed" });
  });

  it("reports a host that does not resolve as unreachable", async () => {
    const failed = await resolvePublic("example.com", {
      resolve: async () => {
        throw new Error("ENOTFOUND");
      },
      addressAllowed: allow,
    });
    expect(failed).toMatchObject({ ok: false, reason: "unreachable" });
    const empty = await resolvePublic("example.com", {
      resolve: async () => [],
      addressAllowed: allow,
    });
    expect(empty).toMatchObject({ ok: false, reason: "unreachable" });
  });
});

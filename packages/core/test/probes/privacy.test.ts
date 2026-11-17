// Adversarial probes for the privacy validator. Each probe would go green if its rule were removed.
import {
  assertRecordPrivate,
  assertTextPrivate,
  checkRecordPrivacy,
  checkTextPrivacy,
  PrivacyError,
} from "@castellotti/core";
import { describe, expect, it } from "vitest";

const none = { attribution: "none" } as const;
const credit = { attribution: "credit" } as const;

const gap = {
  id: "gap-1",
  store: "main",
  terms: ["deploy", "servic"],
  firstSeen: "2026-11-10",
  lastSeen: "2026-11-11",
  count: 3,
  status: "open",
};

describe("records", () => {
  it("accepts a well-formed gap record", () => {
    expect(checkRecordPrivacy(gap, "gap", none)).toEqual([]);
  });

  it.each([
    ["question"],
    ["query"],
    ["prompt"],
    ["user"],
    ["userId"],
    ["user_name"],
    ["email"],
    ["contactEmail"],
    ["ip"],
    ["client-ip"],
    ["ipAddress"],
    ["session"],
    ["sessionId"],
    ["userAgent"],
    ["QUERY_TEXT"],
  ])("rejects forbidden key %s in a gap record", (key) => {
    const violations = checkRecordPrivacy({ ...gap, [key]: "x" }, "gap", none);
    expect(violations).toContainEqual(
      expect.objectContaining({
        rule: "forbidden-key",
        where: key.match(/^[A-Za-z_][\w-]*$/) ? key : `[${JSON.stringify(key)}]`,
      }),
    );
  });

  it("finds forbidden keys at any depth", () => {
    const record = { facts: [{ meta: { prompt: "how do I deploy?" } }] };
    expect(checkRecordPrivacy(record, "change", none)).toContainEqual(
      expect.objectContaining({ rule: "forbidden-key", where: "facts[0].meta.prompt" }),
    );
  });

  it("does not flag keys that merely contain a forbidden word", () => {
    const record = {
      pipeline: 1,
      zip: 2,
      ipsum: 3,
      sessionless: 4,
      queryable: 5,
      tip: 6,
      status: 7,
    };
    expect(checkRecordPrivacy(record, "counter", none)).toEqual([]);
  });

  it.each([
    ["datetime string", { lastSeen: "2026-11-11T09:30:00Z" }],
    ["datetime without offset", { lastSeen: "2026-11-11T09:30" }],
    ["Date object", { lastSeen: new Date("2026-11-11T09:30:00Z") }],
    ["epoch number under a time key", { seenAt: 1_762_853_400_000 }],
  ])("rejects a sub-day timestamp in a gap record (%s)", (_name, patch) => {
    expect(checkRecordPrivacy({ ...gap, ...patch }, "gap", none)).toContainEqual(
      expect.objectContaining({ rule: "sub-day-timestamp" }),
    );
  });

  it("rejects a sub-day timestamp in a counter record", () => {
    expect(
      checkRecordPrivacy(
        { day: "2026-11-11", at: "2026-11-11T09:30:00Z", lookups: 4 },
        "counter",
        none,
      ),
    ).toContainEqual(expect.objectContaining({ rule: "sub-day-timestamp", where: "at" }));
  });

  it("allows datetimes where they are needed (cache, ledger)", () => {
    expect(checkRecordPrivacy({ at: "2026-11-11T09:30:00Z" }, "cache", none)).toEqual([]);
    expect(
      checkRecordPrivacy({ expires: "2026-11-11T10:30:00Z", status: "failed" }, "ledger", none),
    ).toEqual([]);
  });

  it("rejects a contributor label when attribution is none", () => {
    const change = { store: "main", concept: "a", contributor: "team-x" };
    expect(checkRecordPrivacy(change, "change", none)).toContainEqual(
      expect.objectContaining({ rule: "contributor", where: "contributor" }),
    );
    expect(checkRecordPrivacy({ contributedBy: "team-x" }, "log", none)).toContainEqual(
      expect.objectContaining({ rule: "contributor" }),
    );
  });

  it("allows a contributor label when attribution is credit", () => {
    expect(checkRecordPrivacy({ store: "main", contributor: "team-x" }, "change", credit)).toEqual(
      [],
    );
  });

  it("rejects email and IP addresses in values of content-free records", () => {
    expect(
      checkRecordPrivacy({ ...gap, terms: ["alice@example.com"] }, "gap", none),
    ).toContainEqual(expect.objectContaining({ rule: "email", where: "terms[0]" }));
    expect(
      checkRecordPrivacy({ status: "failed", url: "https://203.0.113.9/pr/1" }, "ledger", none),
    ).toContainEqual(expect.objectContaining({ rule: "ip-address", where: "url" }));
  });

  it("does not scan fact content taken from sources", () => {
    // Source text may legitimately mention addresses; only keys are checked in change sets.
    const change = { store: "main", value: "Bind to 127.0.0.1 and mail ops@example.com" };
    expect(checkRecordPrivacy(change, "change", none)).toEqual([]);
  });

  it("throws a PrivacyError that lists every violation", () => {
    expect(() => assertRecordPrivate({ ...gap, query: "x", user: "y" }, "gap", none)).toThrow(
      PrivacyError,
    );
    try {
      assertRecordPrivate({ ...gap, query: "x", user: "y" }, "gap", none);
    } catch (e) {
      expect((e as PrivacyError).violations).toHaveLength(2);
    }
  });

  it("handles cycles without looping", () => {
    const a: Record<string, unknown> = { name: "a" };
    a.self = a;
    expect(checkRecordPrivacy(a, "log", none)).toEqual([]);
  });
});

describe("text", () => {
  const commit = [
    "Update services/service-a#run-locally from readme",
    "",
    "Source: https://github.com/example-org/service-a/blob/main/README.md",
    "Verdict: re-derived at rev 0123abc",
  ].join("\n");

  it("accepts a commit message built from fact key, source and verdict", () => {
    expect(checkTextPrivacy(commit, "commit-message", none)).toEqual([]);
  });

  it.each([
    ["email", "Reported by alice@example.com", "email"],
    ["IPv4", "Request from 198.51.100.23", "ip-address"],
    ["IPv4 at sentence end", "Request from 198.51.100.23.", "ip-address"],
    ["IPv6", "Request from 2001:db8::8a2e:370:7334", "ip-address"],
    ["full IPv6", "from 2001:0db8:0000:0000:0000:ff00:0042:8329 today", "ip-address"],
    ["query label", "query: how do I run service-a", "forbidden-label"],
    ["prompt label", "Prompt = run it", "forbidden-label"],
    ["user label", "user=alice", "forbidden-label"],
    ["session label", "session-id: 1234", "forbidden-label"],
  ])("rejects %s", (_name, line, rule) => {
    expect(checkTextPrivacy(`${commit}\n${line}`, "pr-body", none)).toContainEqual(
      expect.objectContaining({ rule, where: "line 5" }),
    );
  });

  it.each([
    ["a version number", "Bump to 1.2.3"],
    ["a clock time", "Ran at 12:30:45"],
    ["a C++ scope", "Use std::vector"],
    ["a MAC-like pair list", "ratio 3:4:5"],
    ["a plain word containing 'ip'", "Shipping the zip"],
  ])("does not flag %s", (_name, line) => {
    expect(checkTextPrivacy(line, "log-line", none)).toEqual([]);
  });

  it.each([
    "Contributed-by: team-x",
    "Co-authored-by: A <a@example.invalid>",
    "Signed-off-by: someone",
  ])("rejects identity trailer %j when attribution is none", (trailer) => {
    expect(checkTextPrivacy(`${commit}\n\n${trailer}`, "commit-message", none)).toContainEqual(
      expect.objectContaining({ rule: "identity-trailer" }),
    );
  });

  it("allows a Contributed-by trailer when attribution is credit", () => {
    expect(
      checkTextPrivacy(`${commit}\n\nContributed-by: team-x`, "commit-message", credit),
    ).toEqual([]);
  });

  it("throws on violation", () => {
    expect(() => assertTextPrivate("user: alice", "log-line", none)).toThrow(/log-line/);
    expect(() => assertTextPrivate(commit, "commit-message", none)).not.toThrow();
  });
});

describe("review regressions", () => {
  it.each([
    ["snake_case time key", { created_at: 1_731_300_000_000 }],
    ["array under a time key", { seenAt: [1_731_300_000_000] }],
    ["ts key", { ts: 1_731_300_000_000 }],
    ["suffix in camelCase", { lastSeenTime: 1_731_300_000_000 }],
    ["space-separated datetime", { when: "2026-11-11 10:30:00" }],
    ["bare time of day", { when: "10:30" }],
    ["timestamp as a key", { "2026-11-11T10:30": 5 }],
  ])("rejects sub-day time in a counter record: %s", (_name, record) => {
    expect(checkRecordPrivacy(record, "counter", none)).toContainEqual(
      expect.objectContaining({ rule: "sub-day-timestamp" }),
    );
  });

  it("allows plain counts in a counter record", () => {
    const record = { day: "2026-11-11", lookups: 3, verified: 2, failed: 1 };
    expect(checkRecordPrivacy(record, "counter", none)).toEqual([]);
  });

  it.each([
    ["email", { "alice@example.com": 3 }, "email"],
    ["IP", { "10.1.2.3": 1 }, "ip-address"],
  ])("scans object keys for %s", (_name, record, rule) => {
    expect(checkRecordPrivacy(record, "counter", none)).toContainEqual(
      expect.objectContaining({ rule }),
    );
  });

  it.each([
    ["Map", { m: new Map([["user", "alice@example.com"]]) }],
    ["Set", { s: new Set(["alice@example.com"]) }],
    ["class instance", { c: new (class Holder {})() }],
  ])("fails closed on a %s", (_name, record) => {
    expect(checkRecordPrivacy(record, "change", none)).toContainEqual(
      expect.objectContaining({ rule: "opaque-value" }),
    );
  });

  it.each([["HTTPQuery"], ["clientIPv6"], ["remoteAddr"], ["ipv4"]])("rejects key %s", (key) => {
    expect(checkRecordPrivacy({ [key]: "x" }, "log", none)).toContainEqual(
      expect.objectContaining({ rule: "forbidden-key" }),
    );
  });

  it("scans contributor values for addresses in every kind, even under credit", () => {
    expect(
      checkRecordPrivacy({ contributor: "alice@example.com" }, "change", credit),
    ).toContainEqual(expect.objectContaining({ rule: "email", where: "contributor" }));
    expect(checkRecordPrivacy({ contributor: "team-x" }, "change", credit)).toEqual([]);
  });

  it.each([
    ["user_id=42", "forbidden-label"],
    ["userId: 42", "forbidden-label"],
    ["cookie: abc", "forbidden-label"],
    ["Author: Alice", "forbidden-label"],
    ["x-user: alice", "forbidden-label"],
    ["Tested-by: Alice", "identity-trailer"],
    ["Suggested-by: Alice", "identity-trailer"],
    ["log from root@localhost", "email"],
    ["mail alice@corp please", "email"],
    ["Contributor: alice", "contributor"],
    ["contributed-by = alice", "contributor"],
    ["Contributors: alice, bob", "contributor"],
    ["1user: x", "forbidden-label"],
    ["see x_user : y", "forbidden-label"],
  ])("rejects %j in text", (line, rule) => {
    expect(checkTextPrivacy(line, "commit-message", none)).toContainEqual(
      expect.objectContaining({ rule }),
    );
  });

  it("allows contributor labels in text when attribution is credit", () => {
    expect(checkTextPrivacy("Contributor: team-x", "pr-body", credit)).toEqual([]);
  });

  it("scans labels in linear time", () => {
    const started = performance.now();
    checkTextPrivacy(`${"1a".repeat(200_000)}`, "log-line", none);
    checkTextPrivacy(`${"a-".repeat(200_000)} x`, "log-line", none);
    checkTextPrivacy(`${"a ".repeat(200_000)}`, "log-line", none);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it.each([["Bump pkg@1.2.3"], ["npm i @scope/pkg"], ["Source: https://example.com/a"]])(
    "does not flag %j",
    (line) => {
      expect(checkTextPrivacy(line, "commit-message", none)).toEqual([]);
    },
  );
});

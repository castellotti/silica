import {
  isLevel,
  isProblem,
  LEVELS,
  PROBLEMS,
  readXSilica,
  type Validation,
  validateExtract,
  validateFactSpec,
  validateLocus,
  validateSourceRecipe,
  validateVerdict,
  validateXSilica,
} from "@castellotti/core";
import { describe, expect, it } from "vitest";
import { expectError } from "./helpers.ts";

const HEX = "a".repeat(64);

/** A valid value must come back unchanged, and survive a JSON round trip. */
function expectRoundTrip<T>(validate: (v: unknown) => Validation<T>, value: unknown): void {
  const first = validate(value);
  expect(first).toMatchObject({ ok: true, warnings: [] });
  if (!first.ok) return;
  expect(first.value).toEqual(value);
  const second = validate(JSON.parse(JSON.stringify(first.value)));
  expect(second.ok && second.value).toEqual(first.value);
}

const exampleXSilica = {
  v: 1,
  sources: {
    readme: {
      kind: "git",
      repo: "https://github.com/example-org/service-a",
      ref: "main",
      path: "README.md",
    },
    docs: { kind: "http", url: "https://docs.example.com/service-a" },
    snapshot: { kind: "file", path: "sources/service-a.md" },
    owner: { kind: "attested" },
  },
  facts: [
    {
      id: "run-locally",
      at: { section: "Run Locally" },
      source: "readme",
      mode: "derived",
      extract: { kind: "md-section", heading: "Running locally" },
      pin: { sha256: HEX, rev: "0123abc", at: "2026-11-11T12:00:00Z", fact: HEX },
    },
    {
      id: "port",
      at: { field: "port" },
      source: "docs",
      mode: "pinned",
      extract: { kind: "text-between", start: "Port:", end: "\n" },
      pin: { sha256: HEX, at: "2026-11-11T12:00:00+01:00" },
    },
    {
      id: "build",
      at: { codeblock: { section: "Build", index: 0 } },
      source: "snapshot",
      mode: "derived",
      extract: { kind: "md-codeblock", heading: "Build", index: 1 },
    },
    {
      id: "owner",
      at: { body: true },
      source: "owner",
      mode: "attested",
      attest: { by: "human:team-x", at: "2026-11-01T00:00:00Z", expires: "2027-01-01T00:00:00Z" },
    },
  ],
};

describe("x-silica v1", () => {
  it("round-trips the documented example", () => {
    expectRoundTrip(validateXSilica, exampleXSilica);
  });

  it("defaults missing sources and facts to empty", () => {
    expect(validateXSilica({ v: 1 })).toEqual({
      ok: true,
      value: { v: 1, sources: {}, facts: [] },
      warnings: [],
    });
  });

  it("refuses a newer version with a clear message", () => {
    expectError(validateXSilica({ v: 2 }), "x-silica.v", "version 2 is not supported");
  });

  it.each([
    [{}, "x-silica.v", "is required"],
    [{ v: "1" }, "x-silica.v", "expected an integer"],
    [{ v: 0 }, "x-silica.v", "at least 1"],
    [[], "x-silica", "expected a mapping"],
    [{ v: 1, facts: {} }, "x-silica.facts", "expected a list"],
    [
      { v: 1, sources: { "bad id": { kind: "attested" } } },
      'x-silica.sources["bad id"]',
      "source id",
    ],
  ])("rejects %j", (value, path, text) => {
    expectError(validateXSilica(value), path, text);
  });

  it("rejects duplicate fact ids at the second occurrence", () => {
    const fact = { id: "same", at: { body: true } };
    expectError(
      validateXSilica({ v: 1, facts: [fact, fact] }),
      "x-silica.facts[1].id",
      "duplicate",
    );
  });

  it("reports nested errors with their full path", () => {
    const value = {
      v: 1,
      facts: [
        { id: "ok", at: { body: true } },
        { id: "x", at: { section: "S" }, extract: { kind: "md-section" } },
      ],
    };
    expectError(validateXSilica(value), "x-silica.facts[1].extract.heading", "is required");
  });

  it("accepts unknown keys with a warning that names the path", () => {
    const result = validateXSilica({
      v: 1,
      future: true,
      facts: [{ id: "a", at: { body: true }, note: 1 }],
    });
    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual([
      { path: "x-silica.future", message: expect.stringContaining("unknown key") },
      { path: "x-silica.facts[0].note", message: expect.stringContaining("unknown key") },
    ]);
  });

  it("warns when a fact names a source with no recipe", () => {
    const result = validateXSilica({
      v: 1,
      facts: [{ id: "a", at: { body: true }, source: "readme" }],
    });
    expect(result.ok).toBe(true);
    expect(result.warnings).toContainEqual({
      path: "x-silica.facts[0].source",
      message: expect.stringContaining("no recipe"),
    });
  });
});

describe("locus", () => {
  it.each([
    [{ section: "Run Locally" }],
    [{ field: "project_key" }],
    [{ codeblock: { section: "Build", index: 2 } }],
    [{ body: true }],
  ])("round-trips %j", (value) => {
    expectRoundTrip(validateLocus, value);
  });

  it.each([
    [{}, "at", "exactly one"],
    [{ section: "a", field: "b" }, "at", "exactly one"],
    [{ section: "" }, "at.section", "must not be empty"],
    [{ body: false }, "at.body", "must be true"],
    [{ codeblock: { section: "B", index: -1 } }, "at.codeblock.index", "at least 0"],
    [{ codeblock: { section: "B", index: 1.5 } }, "at.codeblock.index", "integer"],
    [{ codeblock: { section: "B" } }, "at.codeblock.index", "is required"],
  ])("rejects %j", (value, path, text) => {
    expectError(validateLocus(value), path, text);
  });
});

describe("source recipe", () => {
  it.each([
    [{ kind: "file", path: "../snapshots/a.md" }],
    [{ kind: "git", repo: "https://github.com/example-org/a", path: "docs/a.md" }],
    [{ kind: "git", repo: "git@github.com:example-org/a.git", ref: "v1.2.0", path: "a.md" }],
    [{ kind: "git", repo: "ssh://git@github.com/example-org/a.git", path: "a.md" }],
    [{ kind: "http", url: "https://docs.example.com/a?page=2" }],
    [{ kind: "attested" }],
  ])("round-trips %j", (value) => {
    expectRoundTrip(validateSourceRecipe, value);
  });

  it.each([
    [{ kind: "ftp" }, "source.kind", "must be one of"],
    [
      { kind: "git", repo: "https://x.example.com/a", path: "/etc/passwd" },
      "source.path",
      "relative",
    ],
    [{ kind: "git", repo: "https://x.example.com/a", path: "a/../../b" }, "source.path", "'..'"],
    [{ kind: "git", path: "a.md" }, "source.repo", "is required"],
    [{ kind: "http", url: "docs.example.com/a" }, "source.url", "http(s) URL"],
    [{ kind: "http", url: "https://user:pw@docs.example.com/a" }, "source.url", "credentials"],
    [{ kind: "http", url: "https://docs.example.com/a/.\t./b" }, "source.url", "control"],
    [{ kind: "http", url: "https://docs.example.com/a b" }, "source.url", "spaces"],
    [{ kind: "git", repo: "https://github.com/o/r\n", path: "a" }, "source.repo", "control"],
    [
      { kind: "git", repo: "https://ghp_abc@github.com/o/r", path: "a" },
      "source.repo",
      "credentials",
    ],
    [
      { kind: "http", url: "https://docs.example.com/a?access_token=x" },
      "source.url",
      "credentials",
    ],
    [
      { kind: "http", url: "https://docs.example.com/a", token: "x" },
      "source.token",
      "credentials",
    ],
  ])("rejects %j", (value, path, text) => {
    expectError(validateSourceRecipe(value), path, text);
  });
});

describe("extract", () => {
  it.each([
    [{ kind: "whole" }],
    [{ kind: "md-section", heading: "Install", level: 2 }],
    [{ kind: "md-codeblock", heading: "Install", index: 0 }],
    [{ kind: "json-pointer", pointer: "/scripts/build" }],
    [{ kind: "json-pointer", pointer: "" }],
    [{ kind: "json-pointer", pointer: "/a~1b/c~0d" }],
    [{ kind: "text-between", start: "<!-- a -->", end: "<!-- b -->" }],
    [{ kind: "regex", pattern: "version (\\d+)", group: 1, flags: "im" }],
  ])("round-trips %j", (value) => {
    expectRoundTrip(validateExtract, value);
  });

  it("defaults the code block index to 0", () => {
    const result = validateExtract({ kind: "md-codeblock", heading: "Install" });
    expect(result.ok && result.value).toEqual({
      kind: "md-codeblock",
      heading: "Install",
      index: 0,
    });
  });

  it.each([
    [{ kind: "lines", from: 1 }, "extract.kind", "must be one of"],
    [{ kind: "md-section", heading: "A", level: 7 }, "extract.level", "at most 6"],
    [{ kind: "json-pointer", pointer: "scripts" }, "extract.pointer", "start with '/'"],
    [{ kind: "json-pointer", pointer: "/a~2" }, "extract.pointer", "RFC 6901"],
    [{ kind: "text-between", start: "", end: "x" }, "extract.start", "must not be empty"],
    [{ kind: "regex", pattern: "(" }, "extract.pattern", "not a valid regular expression"],
    [{ kind: "regex", pattern: "a".repeat(513) }, "extract.pattern", "at most 512"],
    [{ kind: "regex", pattern: "a", flags: "g" }, "extract.flags", "only i, m, s, u"],
    [{ kind: "regex", pattern: "a", flags: "ii" }, "extract.flags", "at most once"],
  ])("rejects %j", (value, path, text) => {
    expectError(validateExtract(value), path, text);
  });
});

describe("attestation provenance", () => {
  const base = {
    id: "a",
    at: { body: true },
    mode: "attested",
    attest: { by: "human:alex", at: "2026-01-01T00:00:00Z", expires: "2027-01-01T00:00:00Z" },
  };
  const withAttest = (extra: Record<string, unknown>) => ({
    ...base,
    attest: { ...base.attest, ...extra },
  });

  it("keeps an attestation without ref and said valid, and reads both when present", () => {
    const plain = validateFactSpec(base);
    expect(plain.ok && plain.value.attest).toEqual(base.attest);
    const full = validateFactSpec(
      withAttest({ ref: "chat://team-notes/42", said: "The build server moved.\nIn March." }),
    );
    expect(full.ok && full.value.attest).toMatchObject({
      ref: "chat://team-notes/42",
      said: "The build server moved.\nIn March.",
    });
  });

  it.each([
    [{ ref: "" }, "fact.attest.ref", "must not be empty"],
    [{ ref: "x".repeat(501) }, "fact.attest.ref", "at most 500"],
    [{ ref: "a\nb" }, "fact.attest.ref", "one line"],
    [{ ref: "a\u2028b" }, "fact.attest.ref", "one line"],
    [{ ref: "a\u0085b" }, "fact.attest.ref", "one line"],
    [{ ref: "a\u202eb" }, "fact.attest.ref", "one line"],
    [{ said: "a\u009bb" }, "fact.attest.said", "control characters"],
    [{ ref: 7 }, "fact.attest.ref", "expected a string"],
    [{ said: "  " }, "fact.attest.said", "must not be empty"],
    [{ said: "x".repeat(2001) }, "fact.attest.said", "at most 2000"],
    [{ said: "a\u0000b" }, "fact.attest.said", "control characters"],
  ])("rejects %j", (extra, path, message) => {
    const r = validateFactSpec(withAttest(extra));
    expect(r.ok).toBe(false);
    const issue = r.ok ? undefined : r.errors.find((e) => e.path === path);
    expect(issue?.message).toContain(message);
  });

  it("keeps an unknown key of an attestation as a warning, like the rest of the fact entry", () => {
    const r = validateFactSpec(withAttest({ where: "x" }));
    expect(r.ok).toBe(true);
    expect(r.warnings.map((w) => w.path)).toContain("fact.attest.where");
  });

  it("accepts the longest ref and said", () => {
    expect(validateFactSpec(withAttest({ ref: "r".repeat(500), said: "s".repeat(2000) })).ok).toBe(
      true,
    );
  });
});

describe("fact spec", () => {
  it.each([
    [
      { id: "a", at: { body: true }, source: "s", mode: "derived" },
      "fact.extract",
      "required when mode is derived",
    ],
    [
      { id: "a", at: { body: true }, mode: "derived", extract: { kind: "whole" } },
      "fact.source",
      "required",
    ],
    [
      { id: "a", at: { body: true }, source: "s", mode: "pinned", extract: { kind: "whole" } },
      "fact.pin",
      "required",
    ],
    [{ id: "a", at: { body: true }, mode: "attested" }, "fact.attest", "required"],
    [{ id: "A", at: { body: true } }, "fact.id", "[a-z0-9-]+"],
    [{ at: { body: true } }, "fact.id", "is required"],
    [{ id: "a", at: { body: true }, mode: "guessed" }, "fact.mode", "must be one of"],
    [
      {
        id: "a",
        at: { body: true },
        mode: "attested",
        attest: { by: "team-x", at: "2026-01-01T00:00:00Z", expires: "2027-01-01T00:00:00Z" },
      },
      "fact.attest.by",
      "human:<id>",
    ],
    [
      {
        id: "a",
        at: { body: true },
        mode: "attested",
        attest: { by: "human:x", at: "2026-01-01T00:00:00Z", expires: "2025-01-01T00:00:00Z" },
      },
      "fact.attest.expires",
      "later than",
    ],
    [
      {
        id: "a",
        at: { body: true },
        source: "s",
        mode: "pinned",
        extract: { kind: "whole" },
        pin: { sha256: "ABC", at: "2026-01-01T00:00:00Z" },
      },
      "fact.pin.sha256",
      "64 lowercase hex",
    ],
    [
      {
        id: "a",
        at: { body: true },
        source: "s",
        mode: "pinned",
        extract: { kind: "whole" },
        pin: { sha256: HEX, at: "2026-01-01" },
      },
      "fact.pin.at",
      "datetime",
    ],
    [
      {
        id: "a",
        at: { body: true },
        source: "s",
        mode: "pinned",
        extract: { kind: "whole" },
        pin: { sha256: HEX, at: "2026-01-01T12:00:00" },
      },
      "fact.pin.at",
      "UTC offset",
    ],
    [
      {
        id: "a",
        at: { body: true },
        source: "s",
        mode: "pinned",
        extract: { kind: "whole" },
        pin: { sha256: HEX, at: "2026-02-30T12:00:00Z" },
      },
      "fact.pin.at",
      "datetime",
    ],
    [
      {
        id: "a",
        at: { body: true },
        source: "s",
        mode: "pinned",
        extract: { kind: "whole" },
        pin: { sha256: HEX, at: "2026-01-01T12:00:00Z", fact: "abc" },
      },
      "fact.pin.fact",
      "64 lowercase hex",
    ],
  ])("rejects case %#", (value, path, text) => {
    expectError(validateFactSpec(value), path, text);
  });

  it("warns that a fact with a source but no mode cannot be verified", () => {
    const result = validateFactSpec({ id: "a", at: { body: true }, source: "s" });
    expect(result.ok).toBe(true);
    expect(result.warnings).toContainEqual({
      path: "fact.mode",
      message: expect.stringContaining("cannot be verified"),
    });
  });
});

describe("verdict", () => {
  const base = { detail: "Checked.", checkedAt: "2026-11-11T12:00:00Z", cached: false };

  it.each([
    [
      {
        ...base,
        level: "re-derived",
        verified: true,
        source: { id: "readme", resource: "https://example.com/r", rev: "abc" },
      },
    ],
    [{ ...base, level: "unchanged", verified: true }],
    [{ ...base, level: "terms-present", verified: false, problem: "stale" }],
    [{ ...base, level: "attested", verified: false }],
    [
      {
        ...base,
        level: "unverified",
        verified: false,
        problem: "stale",
        missingTerms: ["8080", "v2.1"],
      },
    ],
    [
      {
        ...base,
        level: "unverified",
        verified: false,
        problem: "drifted",
        liveValue: "npm run dev",
      },
    ],
    [{ ...base, level: "unverified", verified: false, problem: "deadline", cached: true }],
  ])("round-trips %j", (value) => {
    expectRoundTrip(validateVerdict, value);
  });

  // Fail closed: the verified flag can never claim more than the level allows.
  it.each([
    [
      { ...base, level: "terms-present", verified: true, problem: "stale" },
      "verdict.verified",
      "must be false",
    ],
    [{ ...base, level: "attested", verified: true }, "verdict.verified", "must be false"],
    [
      { ...base, level: "unverified", verified: true, problem: "stale" },
      "verdict.verified",
      "must be false",
    ],
    [{ ...base, level: "re-derived", verified: false }, "verdict.verified", "must be true"],
    [{ ...base, level: "unverified", verified: false }, "verdict.problem", "required"],
    [
      { ...base, level: "re-derived", verified: true, problem: "drifted", liveValue: "x" },
      "verdict.problem",
      "must be absent",
    ],
    [
      { ...base, level: "unverified", verified: false, problem: "drifted" },
      "verdict.liveValue",
      "exactly when",
    ],
    [
      { ...base, level: "unverified", verified: false, problem: "stale", liveValue: "x" },
      "verdict.liveValue",
      "exactly when",
    ],
    [{ ...base, level: "verified", verified: true }, "verdict.level", "must be one of"],
    [{ ...base, level: "unchanged", verified: true, extra: 1 }, "verdict.extra", "unknown key"],
  ])("rejects case %#", (value, path, text) => {
    expectError(validateVerdict(value), path, text);
  });

  it("guards levels and problems", () => {
    for (const level of LEVELS) expect(isLevel(level)).toBe(true);
    for (const problem of PROBLEMS) expect(isProblem(problem)).toBe(true);
    expect(isLevel("verified")).toBe(false);
    expect(isProblem("missing")).toBe(false);
    expect(isLevel(1)).toBe(false);
  });
});

describe("readXSilica (lenient)", () => {
  const ok = { id: "ok", at: { body: true } };

  it("agrees with the strict validator on a valid block", () => {
    const strict = validateXSilica(exampleXSilica);
    const lenient = readXSilica(exampleXSilica);
    expect(lenient).toMatchObject({ ok: true, errors: [], warnings: strict.warnings });
    expect(lenient.ok && lenient.value).toEqual(strict.ok && strict.value);
  });

  it("keeps valid facts next to an invalid one, which the strict validator rejects whole", () => {
    const value = { v: 1, facts: [ok, { id: "x", at: { section: "S" }, mode: "pinned" }] };
    expect(validateXSilica(value).ok).toBe(false);
    const read = readXSilica(value);
    expect(read.ok).toBe(true);
    expect(read.ok && read.value.facts).toEqual([ok, { id: "x", at: { section: "S" } }]);
    expect(read.errors.map((e) => e.path)).toContain("x-silica.facts[1].source");
  });

  it("does not let a duplicate id's missing pin attach to the kept fact", () => {
    const kept = { id: "p", at: { section: "S" }, source: "s", mode: "derived" };
    const read = readXSilica({
      v: 1,
      sources: { s: { kind: "file", path: "a.md" } },
      facts: [kept, { ...kept, mode: "pinned", extract: { kind: "md-section", heading: "H" } }],
    });
    expect(read.ok && read.unpinned).toEqual([]);
  });

  it("reports a pinned fact with no pin as restorable, and nothing else that is wrong", () => {
    const source = { id: "p", at: { section: "S" }, source: "s", mode: "pinned" };
    const extract = { kind: "md-section", heading: "H" };
    const read = readXSilica({
      v: 1,
      sources: { s: { kind: "file", path: "a.md" } },
      facts: [
        { ...source, extract },
        { ...source, id: "no-extract" },
        { ...source, id: "bad-mode", mode: "pinned", extract, pin: { sha256: "x", at: "y" } },
        { ...source, id: "derived", mode: "derived", extract },
      ],
    });
    expect(read.ok && read.unpinned).toEqual([{ ...source, extract }]);
    expect(read.errors.map((e) => e.path)).toContain("x-silica.facts[0].pin");
    // The restorable fact is still served as an unverified one: no mode, no pin.
    expect(read.ok && read.value.facts.find((f) => f.id === "p")).toEqual({
      id: "p",
      at: { section: "S" },
    });
  });

  it("drops an entry whose id or locus is invalid", () => {
    const read = readXSilica({
      v: 1,
      facts: [ok, { id: "Bad Id", at: { body: true } }, { id: "n" }, 5],
    });
    expect(read.ok && read.value.facts).toEqual([ok]);
    expect(read.errors.map((e) => e.path)).toEqual(
      expect.arrayContaining(["x-silica.facts[1].id", "x-silica.facts[2].at", "x-silica.facts[3]"]),
    );
  });

  it("drops an invalid source recipe and keeps the others", () => {
    const read = readXSilica({
      v: 1,
      sources: { a: { kind: "file", path: "a.txt" }, b: { kind: "file" } },
    });
    expect(read.ok && Object.keys(read.value.sources)).toEqual(["a"]);
    expect(read.errors.map((e) => e.path)).toEqual(["x-silica.sources.b.path"]);
  });

  it("says when a listing was given but invalid, so the caller does not ask for one", () => {
    const bad = readXSilica({ v: 1, store: { id: "x" } });
    expect(bad.ok && bad.storeInvalid).toBe(true);
    expect(bad.ok && bad.value.store).toBeUndefined();
    const none = readXSilica({ v: 1 });
    expect(none.ok && none.storeInvalid).toBe(false);
  });

  it("keeps the first of two facts with one id", () => {
    const read = readXSilica({ v: 1, facts: [ok, { ...ok, at: { section: "S" } }] });
    expect(read.ok && read.value.facts).toEqual([ok]);
    expect(read.errors).toEqual([
      { path: "x-silica.facts[1].id", message: expect.stringContaining("duplicate") },
    ]);
  });

  it.each([[[]], [{ v: 2 }], [{}]])("cannot read %j at all", (value) => {
    expect(readXSilica(value).ok).toBe(false);
  });

  it("reports a facts value that is not a list and reads no facts", () => {
    const read = readXSilica({ v: 1, facts: {} });
    expect(read.ok && read.value.facts).toEqual([]);
    expect(read.errors.map((e) => e.path)).toEqual(["x-silica.facts"]);
  });
});

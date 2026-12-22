import {
  contentHash,
  type Deadline,
  type Fact,
  factFingerprint,
  isSound,
  type Verdict,
  type VerifyDeps,
  validateVerdict,
  verifyFact,
} from "@castellotti/core";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeFetcher, MemoryVerdicts, md, TestClock } from "./helpers.ts";

const SOURCE = md(
  "# service-a",
  "",
  "## Running locally",
  "",
  "Requires Node.js 22.19.0. Listens on port 8787.",
  "",
  "## Deploy",
  "",
  "Push to main.",
);
const REGION = "Requires Node.js 22.19.0. Listens on port 8787.";
const REPO = "https://github.com/example-org/service-a";
/** A pin with no revision whose hash matches no region. */
const MISMATCHED_PIN = { sha256: "0".repeat(64), at: "2026-11-01T00:00:00Z" };

let clock: TestClock;
let fetcher: FakeFetcher;
let state: MemoryVerdicts;
let deps: VerifyDeps;
let deadline: Deadline;

beforeEach(() => {
  clock = new TestClock();
  fetcher = new FakeFetcher("git", SOURCE);
  state = new MemoryVerdicts();
  deps = {
    store: "main",
    storeRevision: "store-1",
    sources: {
      allow: [{ kind: "git", host: "github.com", repo: "example-org/*" }],
      maxAge: { file: 0, git: 5 * 60_000, http: 15 * 60_000 },
      allowRegexExtractor: false,
    },
    fetchers: { git: fetcher },
    state,
    clock,
  };
  deadline = { expiresAt: clock.ms + 3_600_000 };
});

/**
 * A fact pinned in its default form (derived, value REGION, md-section extractor) at rev-1, then
 * changed by `over`. Overriding value, mode, source or extract therefore looks like an edit made
 * after pinning; use {@link repin} for a fact pinned as it now is.
 */
function fact(over: Partial<Fact> = {}): Fact {
  const base = defaults();
  const pin = { ...base.pin, fact: factFingerprint(base) } as Fact["pin"];
  return { ...base, pin, ...over } as Fact;
}

/** The fact re-pinned in its current form. */
function repin(f: Fact): Fact {
  return {
    ...f,
    pin: {
      ...(f.pin ?? MISMATCHED_PIN),
      fact: factFingerprint(f) as string,
    },
  };
}

function defaults(): Fact {
  return {
    key: "services/service-a#run-locally",
    concept: "services/service-a",
    id: "run-locally",
    title: "service-a",
    at: { section: "Run Locally" },
    state: "present",
    value: REGION,
    sourceId: "readme",
    source: { kind: "git", repo: REPO, path: "README.md" },
    sourceRef: { id: "readme", resource: `${REPO}/blob/main/README.md` },
    mode: "derived",
    extract: { kind: "md-section", heading: "Running locally" },
    pin: { sha256: contentHash(REGION), rev: "rev-1", at: "2026-11-01T00:00:00Z" },
  };
}

/** Runs the verifier and checks the verdict's invariants on every result. */
async function verify(f: Fact, d = deps, dl = deadline): Promise<Verdict> {
  const v = await verifyFact(f, d, dl);
  const valid = validateVerdict(v);
  expect(valid.ok, JSON.stringify(valid)).toBe(true);
  return v;
}

describe("before any fetch", () => {
  it.each([
    ["absent", (({ value: _v, ...f }) => ({ ...f, state: "absent" as const }))(fact())],
    ["a placeholder", fact({ state: "placeholder", value: "_Not found._" })],
  ])("reports a fact that is %s as not covered", async (_name, f) => {
    expect(await verify(f)).toMatchObject({ level: "unverified", problem: "not-covered" });
    expect(fetcher.fetches).toBe(0);
  });

  it("1. no source recipe: no-source", async () => {
    const { source: _s, ...noRecipe } = fact();
    expect(await verify(noRecipe)).toMatchObject({ level: "unverified", problem: "no-source" });
  });

  it("2. attested and not expired: attested, not verified, no fetch", async () => {
    const v = await verify(
      fact({
        mode: "attested",
        source: { kind: "attested" },
        attest: { by: "human:x", at: "2026-11-01T00:00:00Z", expires: "2026-12-01T00:00:00Z" },
      }),
    );
    expect(v).toMatchObject({ level: "attested", verified: false });
    expect(v.detail).not.toContain("human:x");
    expect(fetcher.probes + fetcher.fetches).toBe(0);
  });

  it("2. attested with a ref: the detail says where it was said", async () => {
    const v = await verify(
      fact({
        mode: "attested",
        source: { kind: "attested" },
        attest: {
          by: "human:x",
          at: "2026-11-01T00:00:00Z",
          expires: "2026-12-01T00:00:00Z",
          ref: "chat://team-notes/42",
          said: "It moved in March.",
        },
      }),
    );
    expect(v.detail).toBe(
      "A person attested this fact until 2026-12-01T00:00:00Z (said at chat://team-notes/42); it was not checked against a source.",
    );
    expect(v.detail).not.toContain("It moved");
  });

  it.each([
    ["expired", { by: "human:x", at: "2026-10-01T00:00:00Z", expires: "2026-11-12T12:00:00Z" }],
    ["unreadable", { by: "human:x", at: "2026-10-01T00:00:00Z", expires: "soon" }],
    ["missing", undefined],
  ])("2. attestation %s: expired", async (_name, attest) => {
    const f = fact({ mode: "attested", source: { kind: "attested" } });
    if (attest) f.attest = attest;
    else delete f.attest;
    expect(await verify(f)).toMatchObject({ level: "unverified", problem: "expired" });
  });

  it("refuses to fetch an attested source for a derived fact", async () => {
    expect(await verify(fact({ source: { kind: "attested" } }))).toMatchObject({
      problem: "no-source",
    });
  });

  it("refuses a fact without a mode", async () => {
    const { mode: _m, ...noMode } = fact();
    expect(await verify(noMode)).toMatchObject({ level: "unverified", problem: "no-source" });
    expect(fetcher.fetches).toBe(0);
  });

  it("3. source not on the store allowlist: source-not-allowed, no fetch", async () => {
    const f = fact({ source: { kind: "git", repo: "https://github.com/other/x", path: "a.md" } });
    expect(await verify(f)).toMatchObject({ level: "unverified", problem: "source-not-allowed" });
    expect(fetcher.probes + fetcher.fetches).toBe(0);
  });

  it("3. source outside the deployment egress: source-not-allowed", async () => {
    deps.egress = [{ kind: "http", host: "docs.example.com" }];
    expect(await verify(fact())).toMatchObject({ problem: "source-not-allowed" });
    expect(fetcher.fetches).toBe(0);
  });

  it("a kind with no fetcher is unverifiable, never exempt", async () => {
    deps.fetchers = {};
    expect(await verify(fact())).toMatchObject({
      level: "unverified",
      problem: "source-unreachable",
    });
  });

  it("a fetcher registered under the wrong kind is not used", async () => {
    deps.fetchers = { git: new FakeFetcher("http", SOURCE) };
    expect(await verify(fact())).toMatchObject({
      level: "unverified",
      problem: "source-unreachable",
    });
  });

  it("a fact with no extractor cannot be checked", async () => {
    const { extract: _e, ...noExtract } = fact();
    expect(await verify(noExtract)).toMatchObject({ problem: "extract-failed" });
  });
});

describe("4. cache", () => {
  it("answers from a fresh entry for the same store revision, marked cached", async () => {
    const first = await verify(fact());
    expect(first).toMatchObject({ level: "re-derived", cached: false });
    clock.ms += 60_000;
    const second = await verify(fact());
    expect(second).toEqual({ ...first, cached: true });
    expect(fetcher.fetches).toBe(1);
  });

  it("misses once the entry is as old as max age", async () => {
    await verify(fact());
    clock.ms += 5 * 60_000;
    expect(await verify(fact())).toMatchObject({ cached: false });
    expect(fetcher.fetches).toBe(2);
  });

  it("misses on another store revision", async () => {
    await verify(fact());
    expect(await verify(fact(), { ...deps, storeRevision: "store-2" })).toMatchObject({
      cached: false,
    });
  });

  it("does not even read the cache for a kind whose max age is zero", async () => {
    deps.sources.maxAge.git = 0;
    let reads = 0;
    deps.state = {
      getVerdict: async () => {
        reads++;
        return undefined;
      },
      putVerdict: async () => {},
    };
    await verify(fact());
    expect(reads).toBe(0);
  });

  it("never caches a kind whose max age is zero", async () => {
    deps.sources.maxAge.git = 0;
    await verify(fact());
    await verify(fact());
    expect(fetcher.fetches).toBe(2);
  });

  it("ignores an entry stored in the future", async () => {
    await verify(fact());
    clock.ms -= 60_000;
    expect(await verify(fact())).toMatchObject({ cached: false });
  });

  it("ignores an entry whose verdict breaks the invariants", async () => {
    await verify(fact());
    const [key, entry] = [...state.entries][0] ?? [];
    if (!key || !entry) throw new Error("no entry");
    state.entries.set(key, { ...entry, verdict: { ...entry.verdict, level: "unverified" } });
    expect(await verify(fact())).toMatchObject({ level: "re-derived", cached: false });
  });

  it("ignores an entry made for another form of the fact at the same store revision", async () => {
    await verify(fact());
    // An uncommitted edit: the store revision is unchanged, the value is not.
    const v = await verify(fact({ value: "Requires Node.js 20. Listens on port 8787." }));
    expect(v).toMatchObject({ problem: "drifted", cached: false });
    await verify(fact());
    expect(
      await verify(fact({ extract: { kind: "md-section", heading: "Deploy" } })),
    ).toMatchObject({ cached: false });
  });

  it("returns without waiting for a cache write", async () => {
    deps.state = {
      getVerdict: async () => undefined,
      putVerdict: () => new Promise(() => {}),
    };
    expect(await verify(fact())).toMatchObject({ level: "re-derived" });
  });

  it("treats a failing cache as a miss and still answers", async () => {
    deps.state = {
      getVerdict: async () => {
        throw new Error("disk");
      },
      putVerdict: async () => {
        throw new Error("disk");
      },
    };
    expect(await verify(fact())).toMatchObject({ level: "re-derived" });
  });

  it.each([
    ["an extractor failure", { extract: { kind: "md-section", heading: "Missing" } }],
    ["a fetcher refusal", {}],
  ] as const)("does not cache %s", async (name, over) => {
    if (name === "a fetcher refusal") {
      fetcher.onFetch = async () => ({ ok: false, reason: "not-allowed", detail: "private" });
    }
    await verify(repin(fact({ ...over, pin: MISMATCHED_PIN })));
    expect(state.entries.size).toBe(0);
  });

  it("does not cache transient failures", async () => {
    fetcher.onFetch = async () => ({ ok: false, reason: "unreachable", detail: "down" });
    await verify(fact({ pin: { sha256: contentHash(REGION), at: "2026-11-01T00:00:00Z" } }));
    expect(state.entries.size).toBe(0);
  });

  it("caches a drift verdict with its live value", async () => {
    await verify(fact({ value: "old text" }));
    expect([...state.entries.values()][0]?.verdict).toMatchObject({
      problem: "drifted",
      liveValue: REGION,
    });
  });
});

describe("5. probe", () => {
  it("an unmoved revision with intact text is unchanged without a fetch", async () => {
    fetcher.rev = "rev-1";
    const v = await verify(fact());
    expect(v).toMatchObject({ level: "unchanged", verified: true });
    expect(v.source).toEqual({
      id: "readme",
      resource: `${REPO}/blob/main/README.md`,
      rev: "rev-1",
    });
    expect(fetcher.fetches).toBe(0);
  });

  it("a derived fact edited by hand is re-read even if the source has not moved", async () => {
    fetcher.rev = "rev-1";
    const v = await verify(fact({ value: "Requires Node.js 20. Listens on port 8787." }));
    expect(v).toMatchObject({ level: "unverified", problem: "drifted", liveValue: REGION });
    expect(fetcher.fetches).toBe(1);
  });

  it("a derived unchanged says the value equals the pinned text, and is a proof", async () => {
    fetcher.rev = "rev-1";
    const v = await verify(fact());
    expect(v.level).toBe("unchanged");
    expect(v.detail).toContain("equals the source text it was pinned to");
    expect(v.detail).toContain("has not moved");
  });

  it("a derived fact whose pin hashes other text is compared, not trusted", async () => {
    // The pin's fingerprint is current but its region hash is for different text, so an unmoved
    // revision proves nothing about this value. The source says something else: it must drift.
    fetcher.rev = "rev-1";
    const stale = repin(
      fact({ value: "Requires Node.js 20.", pin: { ...MISMATCHED_PIN, rev: "rev-1" } }),
    );
    const v = await verify(stale);
    expect(v).toMatchObject({ level: "unverified", problem: "drifted", liveValue: REGION });
    expect(fetcher.probes).toBe(0);
    expect(fetcher.fetches).toBe(1);
  });

  it("a derived fact equal to the source but with a mismatched pin is re-derived, not unchanged", async () => {
    fetcher.rev = "rev-1";
    const v = await verify(repin(fact({ pin: { ...MISMATCHED_PIN, rev: "rev-1" } })));
    expect(v).toMatchObject({ level: "re-derived", verified: true });
    expect(fetcher.fetches).toBe(1);
  });

  it("a pinned fact with an unmoved revision is unchanged", async () => {
    fetcher.rev = "rev-1";
    expect(await verify(repin(fact({ mode: "pinned", value: "Uses port 8787." })))).toMatchObject({
      level: "unchanged",
    });
    expect(fetcher.fetches).toBe(0);
  });

  it("a pinned fact edited by hand is re-checked even if the source has not moved", async () => {
    fetcher.rev = "rev-1";
    const pinned = repin(fact({ mode: "pinned", value: "Uses port 8787." }));
    const v = await verify({ ...pinned, value: "Uses port 9999." });
    expect(v).toMatchObject({ level: "unverified", problem: "stale", missingTerms: ["9999"] });
  });

  it("a changed extractor or source path is re-checked even if the revision has not moved", async () => {
    fetcher.rev = "rev-1";
    const v = await verify(fact({ extract: { kind: "md-section", heading: "Deploy" } }));
    expect(v).toMatchObject({ problem: "drifted", liveValue: "Push to main." });
    const moved = await verify(fact({ source: { kind: "git", repo: REPO, path: "OTHER.md" } }));
    expect(moved.level).not.toBe("unchanged");
    expect(fetcher.fetches).toBe(2);
  });

  it("a pin without a fact fingerprint never shortcuts", async () => {
    fetcher.rev = "rev-1";
    const f = fact();
    const { fact: _f, ...bare } = f.pin ?? { sha256: "", at: "" };
    expect(await verify({ ...f, pin: bare })).toMatchObject({ level: "re-derived" });
    expect(fetcher.probes).toBe(0);
  });

  it("skips the probe without a pinned revision", async () => {
    await verify(fact({ pin: MISMATCHED_PIN }));
    expect(fetcher.probes).toBe(0);
  });

  it("a failed probe falls through to a full fetch", async () => {
    fetcher.onProbe = async () => ({ ok: false, reason: "unreachable", detail: "HEAD refused" });
    expect(await verify(fact())).toMatchObject({ level: "re-derived" });
    expect(fetcher.fetches).toBe(1);
  });

  it.each([
    ["not-allowed", "source-not-allowed"],
    ["deadline", "deadline"],
  ] as const)("a probe refused as %s stops without a fetch", async (reason, problem) => {
    fetcher.onProbe = async () => ({ ok: false, reason, detail: "x" });
    expect(await verify(fact())).toMatchObject({ level: "unverified", problem });
    expect(fetcher.fetches).toBe(0);
  });
});

describe("a source whose text has footnote markers", () => {
  const NOTED = "Mulch with straw[^1] ok\n\n[^1]: a footnote\n";
  /** A derived fact whose whole body is a file source's whole text. */
  function body(value: string, text = NOTED): [Fact, VerifyDeps] {
    const file = new FakeFetcher("file", text);
    const f: Fact = {
      key: "turns/s1/p1#turn",
      concept: "turns/s1/p1",
      id: "turn",
      title: "Mulch",
      at: { body: true },
      state: "present",
      value,
      sourceId: "record",
      source: { kind: "file", path: "snapshots/s1.json" },
      mode: "derived",
      extract: { kind: "whole" },
    };
    const d: VerifyDeps = {
      ...deps,
      sources: { ...deps.sources, allow: [{ kind: "file", path: "snapshots" }] },
      fetchers: { file },
    };
    return [f, d];
  }

  it("re-derives a store copy of the same text, footnotes and all", async () => {
    expect(await verify(...body(NOTED))).toMatchObject({ level: "re-derived", verified: true });
  });

  it("re-derives a store copy without the footnote definitions", async () => {
    for (const value of ["Mulch with straw[^1] ok\n", "Mulch with straw ok\n"]) {
      expect(await verify(...body(value))).toMatchObject({ level: "re-derived" });
    }
  });

  it("still finds a real drift, and attaches the source's text as it is", async () => {
    const v = await verify(...body("Mulch with hay[^1] ok\n\n[^1]: a footnote\n"));
    expect(v).toMatchObject({ level: "unverified", problem: "drifted" });
    expect(v.liveValue).toBe("Mulch with straw[^1] ok\n\n[^1]: a footnote");
  });
});

describe("6. fetch, extract and compare", () => {
  it("derived, equal after footnotes are stripped and text normalised: re-derived", async () => {
    const value = md(
      "Requires Node.js 22.19.0. Listens on port 8787.[^readme]   ",
      "",
      "",
      "[^readme]: service-a README",
    );
    expect(await verify(fact({ value }))).toMatchObject({ level: "re-derived", verified: true });
  });

  it("derived, different: drifted with the live value", async () => {
    const v = await verify(fact({ value: "Requires Node.js 20. Listens on port 8787." }));
    expect(v).toMatchObject({ level: "unverified", verified: false, problem: "drifted" });
    expect(v.liveValue).toBe(REGION);
  });

  it("derived, with a plain-text provenance sentence: drifted (provenance belongs in footnotes)", async () => {
    const v = await verify(fact({ value: `${REGION}\n\nTaken from the README.` }));
    expect(v).toMatchObject({ problem: "drifted" });
  });

  it("pinned, region identical though the revision moved: unchanged", async () => {
    const v = await verify(repin(fact({ mode: "pinned", value: "Node 22.19.0 on port 8787." })));
    expect(v).toMatchObject({ level: "unchanged", verified: true });
    expect(fetcher.fetches).toBe(1);
  });

  it("pinned, region identical but the fact edited since: not unchanged", async () => {
    const pinned = repin(fact({ mode: "pinned", value: "Node 22.19.0 on port 8787." }));
    const v = await verify({ ...pinned, value: "Node 22.19.0 on port 9999." });
    expect(v).toMatchObject({ level: "unverified", problem: "stale", missingTerms: ["9999"] });
  });

  describe("pinned, region changed", () => {
    const pinned = (value: string) =>
      fact({
        mode: "pinned",
        value,
        pin: { ...MISMATCHED_PIN, rev: "rev-1" },
      });

    it("all terms present: terms-present / stale, not verified, with the caveat", async () => {
      const v = await verify(pinned("Needs Node.js 22.19.0 and serves on 8787."));
      expect(v).toMatchObject({ level: "terms-present", verified: false, problem: "stale" });
      expect(v.detail).toContain("negation, attribution and meaning were not checked");
    });

    it("a term missing: unverified / stale with the missing terms", async () => {
      const v = await verify(pinned("Needs Node.js 20.1.0 and serves on 8787."));
      expect(v).toMatchObject({ level: "unverified", problem: "stale", missingTerms: ["20.1.0"] });
      expect(v.detail).toContain("20.1.0");
    });

    it("no checkable terms: unverified, never a pass", async () => {
      const v = await verify(pinned("it runs locally"));
      expect(v).toMatchObject({ level: "unverified", problem: "stale" });
      expect(v.missingTerms).toBeUndefined();
    });

    it("a truncated term check: unverified, never a pass", async () => {
      const long = `Port 8787 ${"x".repeat(300)}`;
      fetcher.text = md("## Running locally", "", long);
      const v = await verify(pinned(long));
      expect(v).toMatchObject({ level: "unverified", problem: "stale" });
    });

    it("names at most five missing terms in the detail", async () => {
      const v = await verify(pinned("Ports 1001 1002 1003 1004 1005 1006 1007"));
      expect(v.missingTerms).toHaveLength(7);
      expect(v.detail).toContain("and 2 more");
    });
  });

  it.each([
    ["unreachable", "source-unreachable"],
    ["not-found", "source-unreachable"],
    ["too-large", "source-unreachable"],
    ["unsupported-media-type", "source-unreachable"],
    ["not-allowed", "source-not-allowed"],
    ["deadline", "deadline"],
  ] as const)("fetch failure %s: %s", async (reason, problem) => {
    fetcher.onFetch = async () => ({ ok: false, reason, detail: "x" });
    expect(await verify(fact({ value: "x" }))).toMatchObject({ level: "unverified", problem });
  });

  it("a thrown fetcher error is unverified, never a verified level", async () => {
    fetcher.rev = "rev-1"; // a probe that had answered would have given `unchanged`
    fetcher.onProbe = async () => {
      throw new Error("boom");
    };
    fetcher.onFetch = async () => {
      throw new Error("boom");
    };
    expect(await verify(fact())).toMatchObject({
      level: "unverified",
      problem: "source-unreachable",
    });
    fetcher.onProbe = undefined;
    fetcher.rev = "rev-2";
    fetcher.onFetch = async () => {
      throw new Error("boom");
    };
    expect(await verify(fact())).toMatchObject({
      level: "unverified",
      problem: "source-unreachable",
    });
  });

  it("a malformed fetcher result is unverified", async () => {
    fetcher.onFetch = async () => ({ ok: true }) as never;
    expect(await verify(fact({ value: "x" }))).toMatchObject({ problem: "source-unreachable" });
  });

  it("an extractor failure is extract-failed", async () => {
    const v = await verify(fact({ extract: { kind: "md-section", heading: "Missing" } }));
    expect(v).toMatchObject({ level: "unverified", problem: "extract-failed" });
  });

  it("the regex extractor needs the store setting", async () => {
    const f = fact({ extract: { kind: "regex", pattern: "Node\\.js (\\S+)" }, value: "22.19.0." });
    expect(await verify(f)).toMatchObject({ problem: "extract-failed" });
    deps.sources.allowRegexExtractor = true;
    delete deps.state;
    expect(await verify(f)).toMatchObject({ level: "re-derived" });
  });
});

describe("7. deadline", () => {
  it("a deadline already passed: deadline, no fetch", async () => {
    expect(await verify(fact(), deps, { expiresAt: clock.ms })).toMatchObject({
      problem: "deadline",
    });
    expect(fetcher.probes + fetcher.fetches).toBe(0);
  });

  it("a fetch that runs past the deadline: deadline, even if it succeeds", async () => {
    fetcher.onFetch = async () => {
      clock.ms += 7_200_000;
      return { ok: true, rev: "rev-2", text: SOURCE, mediaType: "text/markdown" };
    };
    expect(await verify(fact({ value: "x" }))).toMatchObject({
      level: "unverified",
      problem: "deadline",
    });
    expect(state.entries.size).toBe(0);
  });

  it("a cache read that runs past the deadline: deadline", async () => {
    deps.state = {
      getVerdict: async () => {
        clock.ms += 7_200_000;
        return undefined;
      },
      putVerdict: async () => {},
    };
    expect(await verify(fact())).toMatchObject({ problem: "deadline" });
  });

  it("a broken clock: unverified", async () => {
    deps.clock = { now: () => new Date(Number.NaN) };
    expect(await verify(fact())).toMatchObject({ level: "unverified" });
    deps.clock = {
      now: () => {
        throw new Error("no clock");
      },
    };
    expect(await verify(fact())).toMatchObject({ level: "unverified" });
  });
});

describe("isSound", () => {
  it("accepts verified levels and attestations without a problem, nothing else", () => {
    expect(isSound({ verified: true, level: "re-derived" })).toBe(true);
    expect(isSound({ verified: false, level: "attested" })).toBe(true);
    expect(isSound({ verified: false, level: "attested", problem: "expired" })).toBe(false);
    expect(isSound({ verified: false, level: "terms-present" })).toBe(false);
    expect(isSound({ verified: false, level: "unverified", problem: "no-source" })).toBe(false);
  });
});

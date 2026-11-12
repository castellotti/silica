import {
  contentHash,
  type Deadline,
  type Fact,
  type Verdict,
  type VerifyDeps,
  validateVerdict,
  verifyFact,
} from "@silica/core";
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

function fact(over: Partial<Fact> = {}): Fact {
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
    ...over,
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
    state.entries.set("main services/service-a#run-locally store-1", {
      at: clock.now().toISOString(),
      verdict: {
        level: "unverified",
        verified: true,
        detail: "forged",
        checkedAt: clock.now().toISOString(),
        cached: false,
      },
    });
    const v = await verify(fact({ value: "something else" }));
    expect(v).toMatchObject({ problem: "drifted", cached: false });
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

  it("a pinned fact with an unmoved revision is unchanged", async () => {
    fetcher.rev = "rev-1";
    expect(await verify(fact({ mode: "pinned", value: "Uses port 8787." }))).toMatchObject({
      level: "unchanged",
    });
  });

  it("skips the probe without a pinned revision", async () => {
    await verify(fact({ pin: { sha256: "0".repeat(64), at: "2026-11-01T00:00:00Z" } }));
    expect(fetcher.probes).toBe(0);
  });

  it("a probe failure is source-unreachable", async () => {
    fetcher.onProbe = async () => ({ ok: false, reason: "unreachable", detail: "down" });
    expect(await verify(fact())).toMatchObject({ problem: "source-unreachable" });
    expect(fetcher.fetches).toBe(0);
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
    const v = await verify(fact({ mode: "pinned", value: "Node 22.19.0 on port 8787." }));
    expect(v).toMatchObject({ level: "unchanged", verified: true });
    expect(fetcher.fetches).toBe(1);
  });

  describe("pinned, region changed", () => {
    const pinned = (value: string) =>
      fact({
        mode: "pinned",
        value,
        pin: { sha256: "0".repeat(64), rev: "rev-1", at: "2026-11-01T00:00:00Z" },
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
    fetcher.onProbe = async () => {
      throw new Error("boom");
    };
    expect(await verify(fact())).toMatchObject({
      level: "unverified",
      problem: "source-unreachable",
    });
    fetcher.onProbe = undefined;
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

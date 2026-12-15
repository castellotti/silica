import {
  buildPin,
  contentHash,
  type Fact,
  factFingerprint,
  isPinCurrent,
  type PinRequest,
  verifyFact,
} from "@castellotti/core";
import { describe, expect, it } from "vitest";
import { FakeFetcher, md, TestClock } from "./helpers.ts";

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
const NOW = new Date("2026-11-15T10:00:00.123Z");

/** A fact; a key given as undefined is left out. */
function fact(over: { [K in keyof Fact]?: Fact[K] | undefined } = {}): Fact {
  const f: Fact = {
    key: "services/a#run",
    concept: "services/a",
    id: "run",
    title: "a",
    at: { section: "Run" },
    state: "present",
    value: `${REGION}[^readme]`,
    sourceId: "readme",
    source: { kind: "git", repo: "https://github.com/example-org/service-a", path: "README.md" },
    mode: "derived",
    extract: { kind: "md-section", heading: "Running locally" },
    ...(over as Partial<Fact>),
  };
  for (const [k, v] of Object.entries(over)) if (v === undefined) delete f[k as keyof Fact];
  return f;
}

function request(f: Fact, text = SOURCE): PinRequest {
  return { fact: f, rev: "rev-1", text, now: NOW, extractOptions: { allowRegex: false } };
}

describe("buildPin", () => {
  it("pins a derived fact that equals its region, with the fact fingerprint", () => {
    const f = fact();
    const result = buildPin(request(f));
    expect(result).toEqual({
      ok: true,
      pin: {
        sha256: contentHash(REGION),
        rev: "rev-1",
        at: "2026-11-15T10:00:00Z",
        fact: factFingerprint(f),
      },
    });
    expect(factFingerprint(f)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuses a derived fact whose value is not the region, and returns the live value", () => {
    const result = buildPin(request(fact({ value: "Requires Node.js 20." })));
    expect(result).toMatchObject({ ok: false, reason: "differs", liveValue: REGION });
  });

  it("pins a pinned fact whose terms all occur in the region", () => {
    const f = fact({ mode: "pinned", value: "Needs Node.js 22.19.0 and serves on port 8787." });
    const result = buildPin(request(f));
    expect(result).toMatchObject({ ok: true, termCheck: { missing: [] } });
    expect(result.ok && result.pin.sha256).toBe(contentHash(REGION));
    expect(result.ok && result.pin.fact).toBe(factFingerprint(f));
    expect(result.ok && result.termCheck?.terms).toBeGreaterThan(1);
  });

  it("does not pin a pinned fact with a term the source does not have", () => {
    const f = fact({ mode: "pinned", value: "Needs Node.js 22.19.0 and serves on port 9999." });
    const result = buildPin(request(f));
    expect(result).toMatchObject({
      ok: false,
      reason: "terms-missing",
      termCheck: { missing: ["9999"] },
    });
  });

  it("does not pin a pinned fact with nothing checkable in it", () => {
    const result = buildPin(request(fact({ mode: "pinned", value: "It runs well." })));
    expect(result).toMatchObject({ ok: false, reason: "no-terms" });
  });

  it("refuses what cannot be pinned, with a reason each", () => {
    const reason = (over: Parameters<typeof fact>[0]) => {
      const r = buildPin(request(fact(over)));
      return r.ok ? "pinned" : r.reason;
    };
    expect(reason({ state: "placeholder", value: "_Not found._" })).toBe("no-value");
    expect(reason({ state: "absent" })).toBe("no-value");
    expect(reason({ mode: undefined })).toBe("no-mode");
    expect(reason({ mode: "attested" })).toBe("attested");
    expect(reason({ source: undefined })).toBe("no-source");
    expect(reason({ source: { kind: "attested" } })).toBe("no-source");
    expect(reason({ extract: undefined })).toBe("no-extractor");
    expect(reason({ extract: { kind: "md-section", heading: "Missing" } })).toBe("extract-failed");
  });

  it("makes a pin the verifier accepts as unchanged while the fact is as pinned", async () => {
    for (const f of [
      fact(),
      fact({ mode: "pinned", value: "Needs Node.js 22.19.0 and serves on port 8787." }),
    ]) {
      const fetcher = new FakeFetcher("git", SOURCE);
      const built = buildPin({ ...request(f), rev: fetcher.rev });
      if (!built.ok) throw new Error(built.detail);
      const clock = new TestClock();
      const verdict = await verifyFact(
        { ...f, pin: built.pin },
        {
          store: "main",
          storeRevision: "s",
          sources: {
            allow: [{ kind: "git", host: "github.com", repo: "example-org/*" }],
            maxAge: { file: 0, git: 0, http: 0 },
            allowRegexExtractor: false,
          },
          fetchers: { git: fetcher },
          clock,
        },
        { expiresAt: clock.ms + 60_000 },
      );
      expect(verdict.level).toBe("unchanged");
    }
  });

  it("pins a derived fact whose source has footnotes, and the verifier accepts it as unchanged", async () => {
    const noted = md(
      "# service-a",
      "",
      "## Running locally",
      "",
      `${REGION}[^1]`,
      "",
      "[^1]: from the README",
    );
    for (const value of [`${REGION}[^1]\n\n[^1]: from the README`, REGION]) {
      const f = fact({ value });
      const fetcher = new FakeFetcher("git", noted);
      const built = buildPin({ ...request(f, noted), rev: fetcher.rev });
      if (!built.ok) throw new Error(built.detail);
      const clock = new TestClock();
      const verdict = await verifyFact(
        { ...f, pin: built.pin },
        {
          store: "main",
          storeRevision: "s",
          sources: {
            allow: [{ kind: "git", host: "github.com", repo: "example-org/*" }],
            maxAge: { file: 0, git: 0, http: 0 },
            allowRegexExtractor: false,
          },
          fetchers: { git: fetcher },
          clock,
        },
        { expiresAt: clock.ms + 60_000 },
      );
      expect(verdict.level).toBe("unchanged");
      expect(fetcher.fetches).toBe(0);
    }
  });

  it("makes a pin that stops speaking for the fact when the value is edited afterwards", () => {
    const f = fact({ mode: "pinned", value: "Needs Node.js 22.19.0 and serves on port 8787." });
    const built = buildPin(request(f));
    if (!built.ok) throw new Error(built.detail);
    const edited = { ...f, value: "Needs Node.js 22.19.0 and serves on port 8788." };
    expect(built.pin.fact).not.toBe(factFingerprint(edited));
  });
});

describe("isPinCurrent", () => {
  const pin = { sha256: "a", rev: "r", at: "2026-01-01T00:00:00Z", fact: "f" };

  it("ignores the time, and nothing else", () => {
    expect(isPinCurrent(pin, { ...pin, at: "2026-11-15T10:00:00Z" })).toBe(true);
    expect(isPinCurrent(pin, { ...pin, sha256: "b" })).toBe(false);
    expect(isPinCurrent(pin, { ...pin, rev: "s" })).toBe(false);
    expect(isPinCurrent(pin, { ...pin, fact: "g" })).toBe(false);
    expect(isPinCurrent(undefined, pin)).toBe(false);
  });

  it("does not take a pin with no fingerprint or revision for current", () => {
    const { fact: _fact, ...old } = pin;
    expect(isPinCurrent(old, pin)).toBe(false);
    const { rev: _rev, ...norev } = pin;
    expect(isPinCurrent(norev, pin)).toBe(false);
  });
});

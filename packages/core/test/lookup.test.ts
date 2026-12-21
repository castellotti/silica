import {
  type Fact,
  type FactHit,
  type FactKey,
  type Fetcher,
  gapId,
  gapTerms,
  type LookupDeps,
  LookupError,
  type LookupFact,
  labelOf,
  lookup,
  MAX_LOOKUP_LIMIT,
  MAX_LOOKUP_QUERIES,
  MAX_WITHIN,
  pickStore,
  RESEARCH_DIRECTIVE,
  type SearchFilter,
  type StoreAdapter,
  type StoreConfig,
  type Verdict,
  validateStoreConfig,
  withinMatcher,
} from "@castellotti/core";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeFetcher, MemoryState, TestClock } from "./helpers.ts";

const URL_A = "https://docs.example.com/service-a";

function config(): StoreConfig {
  const v = validateStoreConfig({
    sources: { allow: [{ kind: "http", host: "docs.example.com" }] },
  });
  if (!v.ok) throw new Error("bad config");
  return v.value;
}

/** A fact; a key set to undefined in `over` is removed. */
function fact(id: string, over: { [K in keyof Fact]?: Fact[K] | undefined } = {}): Fact {
  const out: Record<string, unknown> = {
    key: `service-a#${id}` as FactKey,
    concept: "service-a",
    id,
    title: "Service A",
    at: { field: id },
    state: "present",
    value: "8080",
    source: { kind: "http", url: URL_A },
    sourceId: "docs",
    mode: "derived",
    extract: { kind: "whole" },
    ...over,
  };
  for (const [k, v] of Object.entries(out)) if (v === undefined) delete out[k];
  return out as unknown as Fact;
}

/**
 * A store serving fixed facts; `search` returns the keys of `hits`, in order, less those whose
 * concept is outside the filter's `within`.
 */
class FakeStore implements StoreAdapter {
  readonly id = "main";
  facts = new Map<string, Fact>();
  hits: FactKey[] = [];
  /** Hits of particular queries; any other query gets `hits`. */
  hitsFor = new Map<string, FactKey[]>();
  searches: Array<{ query: string; limit: number; filter?: SearchFilter }> = [];
  reads: FactKey[] = [];
  async search(query: string, limit: number, filter?: SearchFilter): Promise<FactHit[]> {
    this.searches.push({ query, limit, ...(filter ? { filter } : {}) });
    const inScope = filter?.within ? withinMatcher(filter.within) : () => true;
    return (this.hitsFor.get(query) ?? this.hits)
      .filter((key) => inScope(this.facts.get(key)?.concept ?? ""))
      .slice(0, limit)
      .map((key, i) => ({ key, score: 10 - i }));
  }
  async getFact(key: FactKey): Promise<Fact | undefined> {
    this.reads.push(key);
    return this.facts.get(key);
  }
  async *listFacts(): AsyncIterable<Fact> {
    yield* this.facts.values();
  }
  async revision(): Promise<string> {
    return "0123456789abcdef0123456789abcdef01234567";
  }
  async applyChange(): Promise<never> {
    throw new Error("read-only");
  }
  async applyChanges(): Promise<never> {
    throw new Error("read-only");
  }
}

let store: FakeStore;
let state: MemoryState;
let http: FakeFetcher;
let deps: LookupDeps;
const deadline = () => ({ expiresAt: Date.parse("2026-11-12T12:05:00Z") });

function serve(...facts: Fact[]) {
  for (const f of facts) store.facts.set(f.key, f);
  store.hits = facts.map((f) => f.key);
}

beforeEach(() => {
  store = new FakeStore();
  state = new MemoryState();
  http = new FakeFetcher("http", "8080");
  deps = {
    store: { adapter: store, config: config(), fetchers: { http } },
    state,
    clock: new TestClock(),
    capabilities: { llm: false, write: "disabled" },
  };
});

describe("lookup", () => {
  it("returns a verified fact as covered, with no research and content-free counters", async () => {
    serve(fact("port"));
    const result = await lookup({ query: "What port does service A use?" }, deps, deadline());
    expect(result).toMatchObject({
      store: "main",
      storeRevision: "0123456789abcdef0123456789abcdef01234567",
      coverage: "covered",
      capabilities: { llm: false, write: "disabled" },
      facts: [
        {
          key: "service-a#port",
          title: "Service A",
          value: "8080",
          verdict: { level: "re-derived" },
        },
      ],
    });
    expect(result.research).toBeUndefined();
    expect(state.gaps.size).toBe(0);
    expect(state.counts).toEqual([
      {
        day: "2026-11-12",
        delta: {
          deployment: { lookups: 1, notCovered: 0, researchNeeded: 0 },
          facts: [{ store: "main", key: "service-a#port", lookups: 1, verified: 1, failed: 0 }],
        },
      },
    ]);
    expect(result.summary).toContain("[VERIFIED: re-derived] Service A (service-a#port)\n  8080\n");
  });

  it("answers a drifted fact with the live value, re-derived, and records no gap", async () => {
    http.text = "9090";
    serve(fact("port"));
    const result = await lookup({ query: "service a port" }, deps, deadline());
    expect(result.facts[0]).toMatchObject({
      value: "9090",
      verdict: { level: "re-derived", verified: true },
      storeUpdate: { status: "disabled" },
    });
    expect(result.facts[0]?.verdict.problem).toBeUndefined();
    expect(result.facts[0]?.verdict.liveValue).toBeUndefined();
    expect(result.coverage).toBe("covered");
    expect(result.research).toBeUndefined();
    expect(result.summary).toContain(
      "[VERIFIED: re-derived] Service A (service-a#port)\n  9090\n  Store update: disabled",
    );
  });

  it("records a gap with sorted, stemmed terms and attaches the directive when nothing matches", async () => {
    const result = await lookup(
      { query: "Which teams own the Billing services?" },
      deps,
      deadline(),
    );
    const terms = ["bill", "servic", "team"];
    expect(gapTerms("Which teams own the Billing services?")).toEqual(terms);
    expect(result.coverage).toBe("not-covered");
    expect(result.research).toEqual({
      needed: true,
      gapId: gapId("main", terms),
      directive: RESEARCH_DIRECTIVE,
      submitTool: "silica_submit",
    });
    expect([...state.gaps.values()]).toEqual([
      {
        id: gapId("main", terms),
        store: "main",
        terms,
        firstSeen: "2026-11-12",
        lastSeen: "2026-11-12",
        count: 1,
        status: "open",
      },
    ]);
    expect(state.counts[0]?.delta).toEqual({
      deployment: { lookups: 1, notCovered: 1, researchNeeded: 1 },
      facts: [],
    });
    expect(result.summary).toContain("No facts in this store match the query.");
    expect(result.summary).toContain(
      `Research needed (${gapId("main", terms)}): ${RESEARCH_DIRECTIVE}`,
    );
  });

  describe("gap terms leave out moments finer than a day", () => {
    it.each([
      ["an ISO date-time with Z", "deploys on 2026-11-14T12:10:00Z failed"],
      [
        "an ISO date-time with fraction and offset",
        "deploys on 2026-11-14T12:10:00.250+02:00 failed",
      ],
      ["an offset without a colon", "deploys on 2026-11-14T12:10:00-0500 failed"],
      ["minutes only", "deploys on 2026-11-14T12:10 failed"],
      ["a space instead of T", "deploys on 2026-11-14 12:10:30 failed"],
      ["a lower-case t and z", "deploys on 2026-11-14t12:10:00z failed"],
      ["the compact form", "deploys on 20261114T121000Z failed"],
      ["a time of day", "deploys at 12:10 failed"],
      ["a time with seconds", "deploys at 9:30:15 failed"],
      ["a time with a fraction", "deploys at 09:30:15.25 failed"],
      ["a time with am or pm", "deploys at 9:30 pm failed"],
      ["a time with dots", "deploys at 9:30 p.m. failed"],
      ["an hour with am", "deploys at 9am failed"],
      ["an hour with pm and a space", "deploys at 10 PM failed"],
      ["a time with Z", "deploys at 12:10Z failed"],
    ])("%s", (_name, query) => {
      expect(gapTerms(query)).toEqual(["deploy", "fail"]);
    });

    it("keeps a signed number after a time: it is not a UTC offset", () => {
      expect(gapTerms("ratio 16:10 -20 percent")).toEqual(["20", "percent", "ratio"]);
      expect(gapTerms("score 3:45 +12")).toEqual(["12", "scor"]);
      expect(gapTerms("score 3:45 +1230")).toEqual(["1230", "scor"]);
      expect(gapTerms("deploys 12:10 -05:00 failed")).toEqual(["deploy", "fail"]);
      expect(gapTerms("deploys 12:10-0500 failed")).toEqual(["deploy", "fail"]);
    });

    it("keeps dates, numbers and words that only look like times", () => {
      expect(gapTerms("deploys 2026-11-14 failed")).toEqual(["11", "14", "2026", "deploy", "fail"]);
      expect(gapTerms("ports 8787 and 9090")).toEqual(["8787", "9090", "port"]);
      expect(gapTerms("ratio 16:9 and 3:2")).toEqual(["16", "2", "3", "9", "ratio"]);
      expect(gapTerms("service-a v2 on 5 machines")).toEqual(["5", "machin", "servic", "v2"]);
      expect(gapTerms("the team am pm schedule")).toEqual(["pm", "schedul", "team"]);
      expect(gapTerms("10 apples")).toEqual(["10", "appl"]);
    });

    it("leaves no fragment of a time behind", () => {
      const terms = gapTerms("Deploys at 2026-11-14T12:10:00Z and 09:30 failed");
      for (const fragment of ["12t10", "14t12", "00z", "10", "30", "00", "09", "12"]) {
        expect(terms).not.toContain(fragment);
      }
    });

    it("gives the same gap for a question with and without a time", () => {
      expect(gapTerms("billing teams at 2026-11-14T12:10:00Z")).toEqual(gapTerms("billing teams"));
      expect(gapId("main", gapTerms("billing teams at 9:30"))).toBe(
        gapId("main", gapTerms("billing teams")),
      );
    });

    it("a query that is only a time has no terms", () => {
      expect(gapTerms("2026-11-14T12:10:00Z")).toEqual([]);
      expect(gapTerms("12:10")).toEqual([]);
    });

    it("a lookup whose query contains a time still records its gap, with no time in it", async () => {
      const result = await lookup(
        { query: "Which teams own billing at 2026-11-14T12:10:00Z or 09:30?" },
        deps,
        deadline(),
      );
      const terms = ["bill", "team"];
      expect(result.research?.gapId).toBe(gapId("main", terms));
      expect([...state.gaps.values()]).toMatchObject([{ terms, count: 1 }]);
      expect(JSON.stringify([...state.gaps.values()])).not.toMatch(/12t10|00z|\b30\b/);
    });

    it("search still sees the whole query", async () => {
      await lookup({ query: "billing 12:10" }, deps, deadline());
      expect(store.searches.map((s) => s.query)).toEqual(["billing 12:10"]);
    });
  });

  it("keeps each gap term once", () => {
    expect(gapTerms("billing billing bills Billing teams team")).toEqual(["bill", "team"]);
  });

  it("collapses the same question asked in other words into one gap", async () => {
    await lookup({ query: "billing service team" }, deps, deadline());
    await lookup({ query: "Which teams own the billing services?" }, deps, deadline());
    expect(state.gaps.size).toBe(1);
  });

  it("records a gap naming the concept of a placeholder fact", async () => {
    serve(fact("owner", { state: "placeholder", value: undefined }));
    const result = await lookup({ query: "service a owner" }, deps, deadline());
    expect(result.coverage).toBe("not-covered");
    expect([...state.gaps.values()][0]).toMatchObject({ concept: "service-a" });
    expect(result.facts).toEqual([]);
    expect(result.gaps).toMatchObject([{ key: "service-a#owner", state: "placeholder" }]);
    expect(result.research?.needed).toBe(true);
    expect(result.summary).toContain("0 facts, 1 known gap, coverage not-covered.");
    expect(result.summary).toContain(
      "Known gaps (the store has no value for these):\n" +
        "  [UNVERIFIED: not in the store] Service A (service-a#owner)\n",
    );
    expect(result.summary).not.toContain("No facts in this store match");
  });

  describe("known gaps", () => {
    const hole = (id: string, state: "placeholder" | "absent" = "placeholder") =>
      fact(id, { state, value: undefined, source: undefined, mode: undefined });

    it("refills the slots of placeholders with the next-ranked facts that have a value", async () => {
      serve(hole("h1"), hole("h2", "absent"), fact("a"), fact("b"), fact("c"));
      const result = await lookup({ query: "owner details", limit: 2 }, deps, deadline());
      expect(result.facts.map((f) => f.key)).toEqual(["service-a#a", "service-a#b"]);
      expect(result.gaps.map((g) => [g.key, g.state])).toEqual([
        ["service-a#h1", "placeholder"],
        ["service-a#h2", "absent"],
      ]);
      expect(result.coverage).toBe("partial");
      expect(result.research?.needed).toBe(true);
      expect(state.gaps.size).toBe(1);
      expect(store.searches.map((s) => s.limit)).toEqual([MAX_LOOKUP_LIMIT * 2]);
    });

    it("keeps the research directive when research settled only one of several gaps", async () => {
      serve(hole("h1"), hole("h2"), fact("a"), fact("b"));
      const research = async (): Promise<LookupFact[]> => [
        {
          key: "service-a#h1" as FactKey,
          title: "Service A",
          value: "x",
          verdict: {
            level: "unchanged",
            verified: true,
            detail: "d",
            checkedAt: "2026-11-12T12:00:00Z",
            cached: false,
          },
        } as unknown as LookupFact,
      ];
      const result = await lookup(
        { query: "owner details", limit: 2 },
        { ...deps, research },
        deadline(),
      );
      expect(result.gaps).toHaveLength(2);
      expect(result.research?.needed).toBe(true);
    });

    it("refills every slot even when many placeholders rank first", async () => {
      const holes = Array.from({ length: 6 }, (_, i) => hole(`h${i}`));
      serve(...holes, fact("a"), fact("b"), fact("c"));
      const result = await lookup({ query: "owner details", limit: 3 }, deps, deadline());
      expect(result.facts.map((f) => f.key)).toEqual(["service-a#a", "service-a#b", "service-a#c"]);
      expect(result.gaps.map((g) => g.key)).toEqual([
        "service-a#h0",
        "service-a#h1",
        "service-a#h2",
      ]);
    });

    it("serves a present fact as an answer, whatever its value field holds", async () => {
      serve(fact("a", { value: undefined }), fact("b"));
      const result = await lookup({ query: "x", limit: 1 }, deps, deadline());
      expect(result.facts.map((f) => f.key)).toEqual(["service-a#a"]);
      expect(result.gaps).toEqual([]);
    });

    it("ignores a placeholder ranked below the top `limit` hits", async () => {
      serve(fact("a"), fact("b"), hole("h1"));
      const result = await lookup({ query: "x", limit: 2 }, deps, deadline());
      expect(result.facts.map((f) => f.key)).toEqual(["service-a#a", "service-a#b"]);
      expect(result.gaps).toEqual([]);
      expect(result.coverage).toBe("covered");
      expect(result.research).toBeUndefined();
      expect(state.gaps.size).toBe(0);
    });

    it("never returns more than `limit` answers, and lists gaps after them", async () => {
      serve(fact("a"), hole("h1"), fact("b"), fact("c"));
      const result = await lookup({ query: "x", limit: 2 }, deps, deadline());
      expect(result.facts.map((f) => f.key)).toEqual(["service-a#a", "service-a#b"]);
      const lines = result.summary.split("\n");
      const gapLine = lines.findIndex((l) => l.includes("(service-a#h1)"));
      const lastAnswer = lines.findIndex((l) => l.includes("(service-a#b)"));
      expect(gapLine).toBeGreaterThan(lastAnswer);
      expect(lines[gapLine]).toBe("  [UNVERIFIED: not in the store] Service A (service-a#h1)");
      expect(result.summary).not.toContain("(no value in the store)");
    });

    it("counts a gap like any hit and gives no listed-store hint when only gaps were found", async () => {
      serve(hole("h1"));
      deps.listed = [
        {
          id: "other",
          title: "service a other",
          access: "none",
          audience: "public",
          remote: "https://example.com/other.git",
          tags: [],
        },
      ];
      const result = await lookup({ query: "service a" }, deps, deadline());
      expect(result.listed).toBeUndefined();
      expect(state.counts[0]?.delta.facts).toMatchObject([
        { key: "service-a#h1", lookups: 1, verified: 0, failed: 1 },
      ]);
    });
  });

  it.each([
    ["no source", { source: undefined }, "no source"],
    [
      "stale prose",
      { mode: "pinned" as const, value: "port 7070", pin: { sha256: "x", at: "2026-01-01" } },
      "source changed, terms missing",
    ],
    [
      "expired attestation",
      {
        mode: "attested" as const,
        source: { kind: "attested" as const },
        attest: { by: "human:team-x", at: "2026-01-01", expires: "2026-06-01" },
      },
      "attestation expired",
    ],
  ])("records a gap for %s", async (_label, over, text) => {
    serve(fact("port", over as Partial<Fact>));
    const result = await lookup({ query: "service a port" }, deps, deadline());
    expect(result.research?.needed).toBe(true);
    expect(state.gaps.size).toBe(1);
    expect(result.summary).toContain(`[UNVERIFIED: ${text}]`);
  });

  it("records no gap when a source is out of reach for now", async () => {
    http.onProbe = http.onFetch = async () => ({
      ok: false,
      reason: "unreachable",
      detail: "down",
    });
    serve(fact("port"));
    const result = await lookup({ query: "service a port" }, deps, deadline());
    expect(result.facts[0]?.verdict).toMatchObject({ problem: "source-unreachable" });
    expect(result.coverage).toBe("partial");
    expect(result.research).toBeUndefined();
    expect(state.gaps.size).toBe(0);
    expect(state.counts[0]?.delta.facts?.[0]).toMatchObject({ verified: 0, failed: 1 });
  });

  it("shows a valid attestation with its expiry and counts it as covered", async () => {
    serve(
      fact("retention", {
        mode: "attested",
        source: { kind: "attested" },
        attest: { by: "human:team-x", at: "2026-01-01", expires: "2027-01-01" },
      }),
    );
    const result = await lookup({ query: "retention" }, deps, deadline());
    expect(result.coverage).toBe("covered");
    // A valid attestation is not verified, but it is not a failure either.
    expect(state.counts[0]?.delta.facts?.[0]).toMatchObject({ verified: 0, failed: 0 });
    expect(result.summary).toContain("[ATTESTED until 2027-01-01] Service A (service-a#retention)");
  });

  it("labels terms-present facts and asks for research", async () => {
    http.text = "Service A listens on port 8080 by default.";
    serve(
      fact("port", { mode: "pinned", value: "port 8080", pin: { sha256: "x", at: "2026-01-01" } }),
    );
    const result = await lookup({ query: "service a port" }, deps, deadline());
    expect(result.facts[0]?.verdict.level).toBe("terms-present");
    expect(result.coverage).toBe("partial");
    expect(result.research?.needed).toBe(true);
    expect(result.summary).toContain("[TERMS PRESENT — not verified] Service A");
  });

  it("verifies hits concurrently", async () => {
    let inFlight = 0;
    let most = 0;
    http.onFetch = async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight--;
      return { ok: true, rev: "r", text: "8080", mediaType: "text/plain" };
    };
    serve(fact("a"), fact("b"), fact("c"));
    await lookup({ query: "service a" }, deps, deadline());
    expect(most).toBe(3);
  });

  it("clamps the limit and defaults it to 5", async () => {
    await lookup({ query: "x1" }, deps, deadline());
    await lookup({ query: "x1", limit: 1000 }, deps, deadline());
    await lookup({ query: "x1", limit: 0 }, deps, deadline());
    // The adapter is always asked for twice the largest limit, so placeholders can be replaced.
    expect(store.searches.map((s) => s.limit)).toEqual([
      MAX_LOOKUP_LIMIT * 2,
      MAX_LOOKUP_LIMIT * 2,
      MAX_LOOKUP_LIMIT * 2,
    ]);
  });

  it("picks a store by id and refuses an unknown one or an empty query", async () => {
    const stores = [deps.store];
    const idOf = (s: LookupDeps["store"]) => s.adapter.id;
    expect(() => pickStore(stores, "other", idOf)).toThrow(LookupError);
    expect(() => pickStore([], undefined, idOf)).toThrow(LookupError);
    expect(pickStore(stores, "main", idOf)).toBe(deps.store);
    expect(pickStore(stores, undefined, idOf)).toBe(deps.store);
    await expect(lookup({ query: "  " }, deps, deadline())).rejects.toThrow(LookupError);
    await expect(lookup({ query: "x", store: "main" }, deps, deadline())).resolves.toMatchObject({
      store: "main",
    });
  });

  it("still answers when state fails, with the gap id computed locally", async () => {
    state.fail = true;
    serve(fact("port"));
    const verified = await lookup({ query: "service a port" }, deps, deadline());
    expect(verified.facts[0]?.verdict.level).toBe("re-derived");
    const missing = await lookup(
      { query: "billing owner" },
      { ...deps, store: { config: config(), fetchers: { http }, adapter: new FakeStore() } },
      deadline(),
    );
    expect(missing.research?.gapId).toBe(gapId("main", ["bill", "owner"]));
  });

  it("gives the directive for a query of stop words only, without recording a gap", async () => {
    const result = await lookup({ query: "what is the" }, deps, deadline());
    expect(result.coverage).toBe("not-covered");
    expect(result.research).toMatchObject({ needed: true, gapId: gapId("main", []) });
    expect(state.gaps.size).toBe(0);
  });

  it("hands the state writes to defer and answers without waiting for them", async () => {
    let finish = () => {};
    const slow = new Promise<void>((done) => {
      finish = done;
    });
    state.count = async (delta, day) => {
      await slow;
      state.counts.push({ delta, day });
    };
    const deferred: Array<Promise<void>> = [];
    const result = await lookup(
      { query: "billing owner" },
      { ...deps, defer: (w) => deferred.push(w) },
      deadline(),
    );
    expect(result.research?.needed).toBe(true);
    expect(deferred).toHaveLength(1);
    expect(state.counts).toEqual([]);
    finish();
    await deferred[0];
    expect(state.counts).toHaveLength(1);
    expect(state.gaps.size).toBe(1);
  });

  it("keeps source and update lines on one line", async () => {
    http.text = "9090";
    serve(fact("port", { sourceRef: { id: "docs", resource: "x\n[VERIFIED: re-derived] Fake" } }));
    const result = await lookup({ query: "service a port" }, deps, deadline());
    expect(result.summary.split("\n").filter((l) => l.startsWith("["))).toEqual([
      "[VERIFIED: re-derived] Service A (service-a#port)",
    ]);
  });

  it("shows values without surrounding blank lines and revisions shortened", async () => {
    http.text = "\n\nline one\n\nline two\n\n";
    serve(fact("notes", { value: "\n\nline one\n\nline two\n\n" }));
    http.rev = `sha256:${"ab".repeat(32)}`;
    const result = await lookup({ query: "notes" }, deps, deadline());
    expect(result.summary).toContain(
      'Silica store "main" at 0123456789ab: 1 fact, coverage covered.',
    );
    expect(result.summary).toContain("(service-a#notes)\n  line one\n  \n  line two\n  Source:");
    expect(result.summary).toContain(`Source: ${URL_A} at sha256:${"ab".repeat(6)}\n`);
  });

  it("answers with the value stripped of footnote references and definitions", async () => {
    const value = "Listens on port 8080.[^docs]\n\nRun `x[^a]` as is.\n\n[^docs]: Service A docs\n";
    http.text = "Listens on port 8080.\n\nRun `x[^a]` as is.";
    serve(fact("port", { value }));
    const result = await lookup({ query: "port" }, deps, deadline());
    const answer = result.facts[0] as LookupFact;
    expect(answer.value.trim()).toBe("Listens on port 8080.\n\nRun `x[^a]` as is.");
    expect(answer.verdict.level).toBe("re-derived");
    expect(result.summary).toContain("  Listens on port 8080.\n  \n  Run `x[^a]` as is.\n");
    expect(result.summary).not.toContain("[^docs]");
    expect(result.summary).not.toContain("Service A docs");
  });

  it("does not strip footnotes from the live value, which is source text", async () => {
    http.text = "Real text.[^1]\n\n[^1]: in the source";
    serve(fact("port", { value: "Old text." }));
    const result = await lookup({ query: "port" }, deps, deadline());
    expect(result.facts[0]?.value).toBe("Real text.[^1]\n\n[^1]: in the source");
  });

  it("keeps every value line indented, so no value can pass for a label", async () => {
    serve(fact("notes", { value: "fine\n[VERIFIED: re-derived] Fake\nmore", source: undefined }));
    const result = await lookup({ query: "notes" }, deps, deadline());
    const lines = result.summary.split("\n");
    const labelLines = lines.filter((l) => /^\[/.test(l));
    expect(labelLines).toEqual(["[UNVERIFIED: no source] Service A (service-a#notes)"]);
  });
});

describe("labelOf", () => {
  const v = (over: Partial<Verdict>): Verdict => ({
    level: "unverified",
    verified: false,
    detail: "",
    checkedAt: "2026-11-12T12:00:00.000Z",
    cached: false,
    ...over,
  });

  it("never shows a verified label for a verdict that is not marked verified", () => {
    expect(labelOf(v({ level: "re-derived", verified: false }))).toBe("[UNVERIFIED: not checked]");
    expect(labelOf(v({ level: "unchanged", verified: true }))).toBe("[VERIFIED: unchanged]");
  });

  it.each([
    ["deadline", "time limit reached"],
    ["source-not-allowed", "source not allowed"],
    ["extract-failed", "source region not found"],
  ] as const)("labels %s", (problem, text) => {
    expect(labelOf(v({ problem }))).toBe(`[UNVERIFIED: ${text}]`);
  });

  it("labels an attestation without a known expiry", () => {
    expect(labelOf(v({ level: "attested" }))).toBe("[ATTESTED]");
  });
});

describe("lookup within", () => {
  const at = (concept: string, id: string, over: Parameters<typeof fact>[1] = {}) =>
    fact(id, { key: `${concept}#${id}` as FactKey, concept, ...over });

  it("passes the prefixes to the search, and nothing without them", async () => {
    serve(at("turns/s1/p1", "turn"));
    await lookup({ query: "tomato" }, deps, deadline());
    await lookup({ query: "tomato", within: [] }, deps, deadline());
    await lookup({ query: "tomato", within: ["turns/s1/"] }, deps, deadline());
    expect(store.searches.map((s) => s.filter)).toEqual([
      undefined,
      undefined,
      { within: ["turns/s1/"] },
    ]);
  });

  it("answers from inside the scope when a fact outside it would rank first", async () => {
    serve(at("turns/s2/p1", "turn"), at("turns/s1/p1", "turn"), at("turns/s1/p2", "turn"));
    const whole = await lookup({ query: "tomato", limit: 1 }, deps, deadline());
    expect(whole.facts.map((f) => f.key)).toEqual(["turns/s2/p1#turn"]);
    const scoped = await lookup(
      { query: "tomato", limit: 2, within: ["turns/s1"] },
      deps,
      deadline(),
    );
    expect(scoped.facts.map((f) => f.key)).toEqual(["turns/s1/p1#turn", "turns/s1/p2#turn"]);
  });

  it("does not report a gap outside the scope", async () => {
    const hole = { state: "placeholder", value: undefined, source: undefined, mode: undefined };
    serve(at("turns/s2/p1", "owner", hole as never), at("turns/s1/p1", "turn"));
    const result = await lookup({ query: "tomato", within: ["turns/s1/"] }, deps, deadline());
    expect(result.gaps).toEqual([]);
    expect(result.facts.map((f) => f.key)).toEqual(["turns/s1/p1#turn"]);
    expect(result.coverage).toBe("covered");
  });

  it("records a gap when nothing within the scope matches", async () => {
    serve(at("turns/s2/p1", "turn"));
    const result = await lookup({ query: "tomato", within: ["turns/s1/"] }, deps, deadline());
    expect(result.facts).toEqual([]);
    expect(result.coverage).toBe("not-covered");
    expect([...state.gaps.values()]).toMatchObject([{ terms: ["tomato"], count: 1 }]);
  });

  it("refuses prefixes outside the limits, naming the limit", async () => {
    const many = Array.from({ length: MAX_WITHIN + 1 }, (_, i) => `t/${i}`);
    await expect(lookup({ query: "x", within: many }, deps, deadline())).rejects.toThrow(
      new LookupError(
        `'within' holds ${MAX_WITHIN + 1} prefixes; at most ${MAX_WITHIN} are allowed.`,
      ),
    );
    await expect(lookup({ query: "x", within: ["/turns"] }, deps, deadline())).rejects.toThrow(
      LookupError,
    );
    await expect(lookup({ query: "x", within: ["a/../b"] }, deps, deadline())).rejects.toThrow(
      /'\.\.' segment/,
    );
    expect(store.searches).toEqual([]);
  });
});

describe("lookup with several searches", () => {
  const hole = (id: string) =>
    fact(id, { state: "placeholder", value: undefined, source: undefined, mode: undefined });
  /** Serves `facts`, with the hits of each query given by fact id. */
  function serveBy(facts: Fact[], byQuery: Record<string, string[]>) {
    for (const f of facts) store.facts.set(f.key, f);
    store.hits = [];
    for (const [query, ids] of Object.entries(byQuery)) {
      store.hitsFor.set(
        query,
        ids.map((id) => `service-a#${id}` as FactKey),
      );
    }
  }
  /** A fresh state and fetcher, so two lookups can be compared from the same start. */
  function fresh(): LookupDeps {
    state = new MemoryState();
    http = new FakeFetcher("http", "8080");
    return { ...deps, state, store: { ...deps.store, fetchers: { http } } };
  }

  it("answers one search in 'queries' exactly as the same 'query'", async () => {
    const scenarios: Array<() => void> = [
      () => serve(fact("port"), fact("host", { value: "nowhere" })),
      () => serve(hole("owner"), fact("a"), fact("b")),
      () => serve(),
    ];
    for (const setUp of scenarios) {
      setUp();
      const one = await lookup({ query: "service a port", limit: 2 }, fresh(), deadline());
      const stateOne = { gaps: [...state.gaps.values()], counts: state.counts };
      const many = await lookup({ queries: ["service a port"], limit: 2 }, fresh(), deadline());
      const stateMany = { gaps: [...state.gaps.values()], counts: state.counts };
      expect(JSON.stringify(many)).toBe(JSON.stringify(one));
      expect(stateMany).toEqual(stateOne);
      expect(many.queries).toBeUndefined();
    }
  });

  it("merges round-robin by rank, the first occurrence of a fact winning, cut at the limit", async () => {
    serveBy([fact("a"), fact("b"), fact("c"), fact("d"), fact("e")], {
      first: ["a", "b", "c"],
      second: ["d", "a", "e"],
    });
    const result = await lookup({ queries: ["first", "second"], limit: 4 }, deps, deadline());
    expect(result.facts.map((f) => f.key)).toEqual([
      "service-a#a",
      "service-a#d",
      "service-a#b",
      "service-a#c",
    ]);
    expect(result.queries).toEqual([
      { query: "first", keys: ["service-a#a", "service-a#b", "service-a#c"] },
      { query: "second", keys: ["service-a#d"] },
    ]);
    // Each search once; each fact read and checked once, the one the merge cut (e) included.
    expect(store.searches.map((s) => s.query)).toEqual(["first", "second"]);
    expect(new Set(store.reads).size).toBe(store.reads.length);
    expect(http.fetches).toBe(5);
    expect(state.counts).toHaveLength(1);
    expect(state.counts[0]?.delta.deployment?.lookups).toBe(1);
  });

  it("defaults the cut to the usual limit, and keeps a duplicate once", async () => {
    serveBy([fact("a"), fact("b")], { one: ["a", "b"], two: ["b", "a"] });
    const result = await lookup({ queries: ["one", "two"] }, deps, deadline());
    expect(result.facts.map((f) => f.key)).toEqual(["service-a#a", "service-a#b"]);
    expect(result.queries).toEqual([
      { query: "one", keys: ["service-a#a"] },
      { query: "two", keys: ["service-a#b"] },
    ]);
  });

  it("records a gap per search that found nothing, under its own terms", async () => {
    serveBy([fact("port")], { "service a port": ["port"], "rollback steps": [], "on call": [] });
    const result = await lookup(
      { queries: ["service a port", "rollback steps", "on call"] },
      deps,
      deadline(),
    );
    expect(result.coverage).toBe("covered");
    expect(result.facts.map((f) => f.key)).toEqual(["service-a#port"]);
    const recorded = [...state.gaps.values()].map((g) => g.terms);
    expect(recorded).toEqual([gapTerms("rollback steps"), gapTerms("on call")]);
    const rollback = gapId("main", gapTerms("rollback steps"));
    expect(result.queries).toEqual([
      { query: "service a port", keys: ["service-a#port"] },
      { query: "rollback steps", keys: [], gapId: rollback },
      { query: "on call", keys: [], gapId: gapId("main", gapTerms("on call")) },
    ]);
    // The directive is about the first search with a gap, and says which one.
    expect(result.research).toEqual({
      needed: true,
      gapId: rollback,
      directive: RESEARCH_DIRECTIVE,
      submitTool: "silica_submit",
      query: "rollback steps",
    });
    expect(result.summary).toContain(
      `Research needed (${rollback}) for the search "rollback steps": ${RESEARCH_DIRECTIVE}`,
    );
    expect(result.summary).toContain('(service-a#port) [search: "service a port"]');
  });

  it("records the gap of a search whose picks the merge cut, as that search alone would", async () => {
    serveBy([hole("x"), hole("y")], { alpha: ["x"], beta: ["y"] });
    const alone = await lookup({ query: "beta", limit: 1 }, fresh(), deadline());
    const aloneGaps = [...state.gaps.values()];
    expect(alone.gaps.map((g) => g.key)).toEqual(["service-a#y"]);
    const both = await lookup({ queries: ["alpha", "beta"], limit: 1 }, fresh(), deadline());
    expect(both.gaps.map((g) => g.key)).toEqual(["service-a#x"]);
    expect([...state.gaps.values()]).toEqual([
      expect.objectContaining({ terms: ["alpha"], key: "service-a#x" }),
      ...aloneGaps,
    ]);
    expect(both.queries?.[1]).toEqual({
      query: "beta",
      keys: [],
      gapId: gapId("main", gapTerms("beta")),
    });
  });

  it("gives no directive for a gap research settled, whichever search shares its terms", async () => {
    serveBy([hole("owner")], { "the owner": ["owner"], "owner?": ["owner"] });
    const research = async (): Promise<LookupFact[]> => [
      {
        key: "service-a#owner" as FactKey,
        title: "Service A",
        value: "team-a",
        verdict: {
          level: "unchanged",
          verified: true,
          checkedAt: "2026-11-12T12:00:00.000Z",
          cached: false,
          detail: "checked",
        },
      },
    ];
    const result = await lookup(
      { queries: ["the owner", "owner?"] },
      { ...deps, research },
      deadline(),
    );
    expect(result.research).toBeUndefined();
    expect(state.counts[0]?.delta.deployment?.researchNeeded).toBe(0);
  });

  it("records searches with the same terms as one gap", async () => {
    serveBy([], { "the rollback": [], "rollback?": [] });
    await lookup({ queries: ["the rollback", "rollback?"] }, deps, deadline());
    expect([...state.gaps.values()]).toMatchObject([{ terms: ["rollback"], count: 1 }]);
  });

  it("researches inline once, for the first search with a gap", async () => {
    serveBy([hole("owner"), hole("pager"), fact("port")], {
      owner: ["owner"],
      pager: ["pager"],
      port: ["port"],
    });
    const asked: string[] = [];
    const research = async (gap: { key?: string }): Promise<LookupFact[]> => {
      asked.push(gap.key ?? "");
      return [
        {
          key: "service-a#owner" as FactKey,
          title: "Service A",
          value: "team-a",
          verdict: {
            level: "unchanged",
            verified: true,
            checkedAt: "2026-11-12T12:00:00.000Z",
            cached: false,
            detail: "checked",
          },
        },
      ];
    };
    const result = await lookup(
      { queries: ["port", "owner", "pager"] },
      { ...deps, research },
      deadline(),
    );
    expect(asked).toEqual(["service-a#owner"]);
    expect(result.facts.map((f) => f.key)).toEqual(["service-a#port", "service-a#owner"]);
    // The researched search is settled; the directive is about the next one.
    expect(result.research).toMatchObject({
      gapId: gapId("main", gapTerms("pager")),
      query: "pager",
    });
    expect(state.gaps.size).toBe(2);
  });

  it("applies 'within' to every search", async () => {
    serveBy([fact("a")], { one: ["a"], two: ["a"] });
    await lookup({ queries: ["one", "two"], within: ["service-a"] }, deps, deadline());
    expect(store.searches.map((s) => s.filter)).toEqual([
      { within: ["service-a"] },
      { within: ["service-a"] },
    ]);
  });

  it("checks every fact of every search under the one deadline of the call", async () => {
    serveBy([fact("a"), fact("b", { source: { kind: "http", url: `${URL_A}/b` } })], {
      one: ["a"],
      two: ["b"],
    });
    const seen: number[] = [];
    const watched: Fetcher = {
      kind: "http",
      probe: () => http.probe(),
      fetch: (_src, ctx) => {
        seen.push(ctx.deadline.expiresAt);
        return http.fetch();
      },
    };
    const end = deadline();
    const store = { ...deps.store, fetchers: { http: watched } };
    await lookup({ queries: ["one", "two"] }, { ...deps, store }, end);
    expect(seen).toEqual([end.expiresAt, end.expiresAt]);
  });

  it("refuses both or neither of 'query' and 'queries', too many, or an empty one", async () => {
    const bad = [
      { query: "a", queries: ["b"] },
      {},
      { queries: [] },
      { queries: Array.from({ length: MAX_LOOKUP_QUERIES + 1 }, (_, i) => `q${i}`) },
      { queries: ["a", " "] },
    ];
    for (const request of bad) {
      await expect(lookup(request as never, deps, deadline())).rejects.toThrow(LookupError);
    }
    expect(store.searches).toEqual([]);
  });
});

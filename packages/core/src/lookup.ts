// The lookup pipeline (read-only): search the store, verify each hit, record knowledge gaps and
// content-free counters, and render the result. No writes to the store and no research yet: a
// drifted fact is reported with its live value and `storeUpdate: disabled`.

import type { AllowRule, StoreConfig } from "./config.ts";
import { stripFootnotes } from "./markdown.ts";
import type {
  Fact,
  LookupFact,
  LookupGap,
  LookupResult,
  Problem,
  StoreUpdate,
  Verdict,
} from "./model.ts";
import type { Clock, CounterDelta, Deadline, Fetcher, StateStore, StoreAdapter } from "./ports.ts";
import { gapId, gapTerms } from "./query.ts";
import { type ListedCandidate, matchListed } from "./registry.ts";
import { renderLookup } from "./render.ts";
import { type FetchedKind, isSound, type VerifyDeps, verifyFact } from "./verify.ts";

/** Hits returned when the caller does not say. */
export const DEFAULT_LOOKUP_LIMIT = 5;
/** Most hits one lookup verifies. */
export const MAX_LOOKUP_LIMIT = 20;
/** Hits asked of the store: twice the most that is returned, so placeholders can be replaced. */
const SEARCH_DEPTH = MAX_LOOKUP_LIMIT * 2;

/**
 * What a client is asked to do when Silica cannot answer from its store. Fixed text; no model is
 * involved.
 */
export const RESEARCH_DIRECTIVE =
  "Silica could not check this against its store. Look into it the usual way, using primary " +
  "sources such as the owning repository or the official documentation; another assistant's or " +
  "an aggregator's answer is not a source. If you find a primary source, call silica_submit with " +
  "the value and where you found it, so the store can be corrected. If you do not, give your " +
  "answer and say plainly that it is unverified.";

export interface LookupRequest {
  query: string;
  /** Store id, for the caller to resolve with {@link pickStore}. Default: the first store. */
  store?: string;
  limit?: number;
}

/** One store as the pipeline needs it. */
export interface LookupStore {
  adapter: StoreAdapter;
  config: StoreConfig;
  /** Fetchers bound to this store's allowlist. */
  fetchers: Partial<Record<FetchedKind, Fetcher>>;
}

export interface LookupDeps {
  /** The store to search (see {@link pickStore}). */
  store: LookupStore;
  egress?: readonly AllowRule[];
  state: Pick<StateStore, "getVerdict" | "putVerdict" | "recordGap" | "count">;
  clock: Clock;
  parseYaml?: (text: string) => unknown;
  capabilities: LookupResult["capabilities"];
  /**
   * Takes the lookup's state writes (gap, counters) so the response need not wait for them; the
   * caller owns them from then on. Without it they are awaited before the lookup returns.
   */
  defer?: (writes: Promise<void>) => void;
  /**
   * Stores a directory lists but this instance does not serve. When no fact matches the query,
   * the result names those that match it (and what reading them takes).
   */
  listed?: readonly ListedCandidate[];
}

/** A request the pipeline cannot serve (unknown store, empty query). */
export class LookupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LookupError";
  }
}

/**
 * Problems that mean the store lacks knowledge, as opposed to a source being out of reach for now
 * (unreachable, not allowed, time limit) or a drift that code repairs. Only these record a gap.
 */
const GAP_PROBLEMS: ReadonlySet<Problem> = new Set([
  "not-covered",
  "no-source",
  "stale",
  "expired",
  "extract-failed",
]);

const WRITES_DISABLED: StoreUpdate = {
  status: "disabled",
  detail: "Writing to the store is not enabled, so the store was not updated.",
};

/**
 * Runs one lookup. State failures (cache, gaps, counters) never fail the lookup; a fact that cannot
 * be checked is labelled, never dropped.
 */
export async function lookup(
  request: LookupRequest,
  deps: LookupDeps,
  deadline: Deadline,
): Promise<LookupResult> {
  if (request.query.trim() === "") throw new LookupError("The query is empty.");
  const { store } = deps;
  const storeId = store.adapter.id;
  const limit = Math.min(
    MAX_LOOKUP_LIMIT,
    Math.max(1, Math.trunc(request.limit ?? DEFAULT_LOOKUP_LIMIT) || DEFAULT_LOOKUP_LIMIT),
  );

  // Ask for far more hits than `limit`: a placeholder among the top ones gives up its answer slot,
  // which the next-ranked fact with a value takes, and a store can hold many placeholders.
  const [storeRevision, hits] = await Promise.all([
    store.adapter.revision(),
    store.adapter.search(request.query, SEARCH_DEPTH),
  ]);
  const ranked = (await Promise.all(hits.map((h) => store.adapter.getFact(h.key)))).filter(
    (f): f is Fact => f !== undefined,
  );
  const hasValue = (f: Fact) => f.state === "present" && f.value !== undefined;
  const gapFacts = ranked.slice(0, limit).filter((f) => !hasValue(f));
  const answers = ranked.filter(hasValue).slice(0, limit);
  // Everything that is reported, in rank order.
  const facts = ranked.filter((f) => answers.includes(f) || gapFacts.includes(f));
  const verifyDeps: VerifyDeps = {
    store: storeId,
    storeRevision,
    sources: store.config.sources,
    ...(deps.egress ? { egress: deps.egress } : {}),
    fetchers: store.fetchers,
    state: deps.state,
    clock: deps.clock,
    ...(deps.parseYaml ? { parseYaml: deps.parseYaml } : {}),
  };
  const verdicts = await Promise.all(facts.map((fact) => verifyFact(fact, verifyDeps, deadline)));

  const attestExpires = new Map<string, string>();
  const results: LookupFact[] = [];
  const gaps: LookupGap[] = [];
  facts.forEach((fact, i) => {
    const verdict = verdicts[i] as Verdict;
    if (fact.state !== "present") {
      gaps.push({ key: fact.key, title: fact.title, state: fact.state, verdict });
      return;
    }
    const value = stripFootnotes(fact.value ?? "");
    const out: LookupFact = { key: fact.key, title: fact.title, value, verdict };
    if (verdict.problem === "drifted") out.storeUpdate = WRITES_DISABLED;
    if (fact.attest) attestExpires.set(fact.key, fact.attest.expires);
    results.push(out);
  });
  const coverage = coverageOf(facts, verdicts);
  const day = today(deps.clock);

  let research: LookupResult["research"];
  const writes: Array<Promise<unknown>> = [];
  const gapFact = facts.find((_, i) => isGap(verdicts[i] as Verdict));
  if (facts.length === 0 || gapFact) {
    // The gap id is a hash of store and terms, so it is known before the gap is recorded. A query
    // of stop words only has no terms to record, but still gets the directive.
    const terms = gapTerms(request.query);
    if (terms.length > 0) {
      const gap = { store: storeId, terms, ...(gapFact ? { concept: gapFact.concept } : {}) };
      writes.push(deps.state.recordGap(gap, day));
    }
    research = {
      needed: true,
      gapId: gapId(storeId, terms),
      directive: RESEARCH_DIRECTIVE,
      submitTool: "silica_submit",
    };
  }
  writes.push(
    deps.state.count(counts(storeId, [...results, ...gaps], coverage, research !== undefined), day),
  );

  // State is best effort: a failed write never fails the lookup.
  const settled = Promise.allSettled(writes).then(() => undefined);
  if (deps.defer) deps.defer(settled);
  else await settled;

  const listed = ranked.length === 0 && deps.listed ? matchListed(request.query, deps.listed) : [];
  const body = {
    store: storeId,
    storeRevision,
    facts: results,
    gaps,
    coverage,
    ...(listed.length > 0 ? { listed } : {}),
    ...(research ? { research } : {}),
  };
  return {
    ...body,
    summary: renderLookup({ ...body, attestExpires }),
    capabilities: deps.capabilities,
  };
}

/** The store with id `id`, or the first store when no id is given. */
export function pickStore<T>(
  stores: readonly T[],
  id: string | undefined,
  idOf: (s: T) => string,
): T {
  const store = id === undefined ? stores[0] : stores.find((s) => idOf(s) === id);
  if (store === undefined) {
    throw new LookupError(id === undefined ? "No store is configured." : `Unknown store: ${id}.`);
  }
  return store;
}

/** Whether a verdict points at missing knowledge (see {@link GAP_PROBLEMS}). */
function isGap(verdict: Verdict): boolean {
  return verdict.problem !== undefined && GAP_PROBLEMS.has(verdict.problem);
}

/**
 * `covered`: every fact has a value that is verified or validly attested. `not-covered`: no fact
 * has a value. `partial`: anything in between.
 */
function coverageOf(
  facts: readonly Fact[],
  verdicts: readonly Verdict[],
): LookupResult["coverage"] {
  if (!facts.some((f) => f.state === "present")) return "not-covered";
  return verdicts.every(isSound) ? "covered" : "partial";
}

/** One counter update for the whole lookup. */
function counts(
  store: string,
  facts: ReadonlyArray<Pick<LookupFact, "key" | "verdict">>,
  coverage: LookupResult["coverage"],
  researchNeeded: boolean,
): CounterDelta {
  return {
    deployment: {
      lookups: 1,
      notCovered: coverage === "not-covered" ? 1 : 0,
      researchNeeded: researchNeeded ? 1 : 0,
    },
    facts: facts.map((f) => ({
      store,
      key: f.key,
      lookups: 1,
      verified: f.verdict.verified ? 1 : 0,
      // A valid attestation has no problem, so it is not a failure.
      failed: f.verdict.problem === undefined ? 0 : 1,
    })),
  };
}

/** Today's date (UTC) as `YYYY-MM-DD`; the epoch date if the clock cannot be read. */
function today(clock: Clock): string {
  try {
    return clock.now().toISOString().slice(0, 10);
  } catch {
    return new Date(0).toISOString().slice(0, 10);
  }
}

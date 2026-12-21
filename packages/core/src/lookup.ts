// The lookup pipeline (read-only): search the store, verify each hit, record knowledge gaps and
// content-free counters, and render the result. No writes to the store and no research yet: a
// drifted fact is reported with its live value and `storeUpdate: disabled`.

import type { AllowRule, StoreConfig } from "./config.ts";
import { stripFootnotes } from "./markdown.ts";
import type {
  Fact,
  FactKey,
  LookupFact,
  LookupGap,
  LookupResult,
  Problem,
  StoreUpdate,
  Verdict,
} from "./model.ts";
import type { Clock, CounterDelta, Deadline, Fetcher, StateStore, StoreAdapter } from "./ports.ts";
import { gapId, gapTerms } from "./query.ts";
import { type ListedCandidate, matchListedAll } from "./registry.ts";
import { renderLookup } from "./render.ts";
import { type Drift, type RepairDeps, repairDrifted } from "./repair.ts";
import { type FetchedKind, isSound, type VerifyDeps, verifyFact } from "./verify.ts";

/** Hits returned when the caller does not say. */
export const DEFAULT_LOOKUP_LIMIT = 5;
/** Most hits one lookup verifies. */
export const MAX_LOOKUP_LIMIT = 20;
/**
 * Hits asked of the store: twice the most that is returned. A placeholder among the top `limit`
 * gives up its answer slot to the next-ranked fact with a value, and a store can hold many.
 */
const SEARCH_DEPTH = MAX_LOOKUP_LIMIT * 2;

/** Most prefixes one lookup's `within` may hold. */
export const MAX_WITHIN = 2000;
/** Longest prefix in a `within`, in characters. */
export const MAX_WITHIN_PREFIX = 400;

/**
 * Why a `within` list cannot be used, or undefined when it can. Outside the limits a lookup is
 * refused rather than cut short: a scope silently narrowed would answer a different question.
 */
export function withinProblem(within: readonly string[]): string | undefined {
  if (within.length > MAX_WITHIN) {
    return `'within' holds ${within.length} prefixes; at most ${MAX_WITHIN} are allowed.`;
  }
  for (const prefix of within) {
    if (prefix.length < 1 || prefix.length > MAX_WITHIN_PREFIX) {
      return `Each 'within' prefix must be 1 to ${MAX_WITHIN_PREFIX} characters long.`;
    }
    if (prefix.startsWith("/")) return `A 'within' prefix must not start with '/': ${prefix}`;
    if (prefix.split("/").includes("..")) {
      return `A 'within' prefix must not have a '..' segment: ${prefix}`;
    }
  }
  return undefined;
}

/**
 * A test for whether a concept id lies within one of `prefixes`: after removing one trailing `/`
 * from a prefix, the concept id equals it or starts with it followed by `/`. Whole path segments
 * only, so `a/b` holds `a/b` and `a/b/c` but not `a/bc`. Built once for many concepts: each test
 * looks up the concept id and its parent paths, not every prefix.
 */
export function withinMatcher(prefixes: readonly string[]): (concept: string) => boolean {
  const set = new Set(prefixes.map((p) => (p.endsWith("/") ? p.slice(0, -1) : p)));
  return (concept) => {
    if (set.has(concept)) return true;
    for (let i = concept.indexOf("/"); i !== -1; i = concept.indexOf("/", i + 1)) {
      if (set.has(concept.slice(0, i))) return true;
    }
    return false;
  };
}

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

/** Whether a lookup result (text, or the data a client hands over) carries a research directive. */
export function needsResearch(response: unknown): boolean {
  const text = typeof response === "string" ? response : JSON.stringify(response ?? "");
  return text.includes(RESEARCH_DIRECTIVE.slice(0, 60)) || /Research needed \(/.test(text);
}

/** Most searches one lookup may run. */
export const MAX_LOOKUP_QUERIES = 8;

/**
 * What to search for: one search (`query`), or several (`queries`) answered by one lookup, under
 * one read of the store and one deadline, their facts merged (see {@link lookup}).
 */
export type LookupSearch =
  | { query: string; queries?: undefined }
  | { queries: readonly string[]; query?: undefined };

/**
 * The searches of a request: exactly one of `query` or `queries`, each with something in it.
 * Throws a {@link LookupError} otherwise, before any store is read.
 */
export function searchesOf(request: LookupSearch): string[] {
  const { query, queries } = request;
  if ((query === undefined) === (queries === undefined)) {
    throw new LookupError("Give exactly one of 'query' or 'queries'.");
  }
  const searches = queries === undefined ? [query as string] : [...queries];
  if (searches.length < 1 || searches.length > MAX_LOOKUP_QUERIES) {
    throw new LookupError(`'queries' must hold 1 to ${MAX_LOOKUP_QUERIES} searches.`);
  }
  if (searches.some((q) => typeof q !== "string" || q.trim() === "")) {
    throw new LookupError(queries === undefined ? "The query is empty." : "A query is empty.");
  }
  return searches;
}

export type LookupRequest = LookupSearch & LookupRequestOptions;

/** Everything about a lookup but what it searches for. */
export interface LookupRequestOptions {
  /** Store id, for the caller to resolve with {@link pickStore}. Default: the first store. */
  store?: string;
  limit?: number;
  /**
   * Concept-path prefixes the lookup is confined to (see {@link withinMatcher}): only facts of
   * concepts within one of them are searched, ranked, returned or reported as gaps. Absent or
   * empty: the whole store. Checked by {@link withinProblem}.
   */
  within?: readonly string[];
  /**
   * The caller's label from the transport (a token label), never from the query. It is written
   * only where the store credits contributors and a bot writes.
   */
  contributor?: string;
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
  /**
   * Inline research (C.6 step 4): looks into a gap within the time that is left and returns what
   * the submit gate accepted, as facts. Without it (no researcher, or inline research off) a gap
   * gets the research directive for the caller. It must not throw; a failure is no facts.
   */
  research?: (gap: InlineGap, deadline: Deadline) => Promise<LookupFact[]>;
  /**
   * Where a repair of a drifted fact goes (see {@link repairDrifted}). Without it the live value
   * is still returned, and the store update is `disabled`.
   */
  repair?: Omit<RepairDeps, "store" | "clock" | "adapter" | "write" | "contributor"> & {
    /** Credit the caller with a trailer: the store credits and the writer is a bot. */
    credit?: boolean;
  };
}

/** The gap an inline research is about, as recorded. */
export interface InlineGap {
  id: string;
  terms: string[];
  concept?: string;
  key?: string;
  /** Title of the concept, for the fact research adds. */
  title?: string;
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
 *
 * With several searches (`queries`) every search runs against the same read of the store and
 * under the same deadline. Each search picks its facts as a lookup of that search alone would;
 * the picks are merged round-robin across the searches (the first occurrence of a fact key wins),
 * at most `limit` facts with a value and `limit` without. Every picked fact is verified once,
 * including one the merge cut, so that a gap is recorded for each search that found nothing
 * usable exactly as that search alone would record it;
 * inline research runs at most once, for the first search with a gap; the research directive
 * names the search whose gap it is about. One search in `queries` is the same lookup as `query`.
 */
export async function lookup(
  request: LookupRequest,
  deps: LookupDeps,
  deadline: Deadline,
): Promise<LookupResult> {
  const searches = searchesOf(request);
  const several = searches.length > 1;
  const within = request.within ?? [];
  const problem = withinProblem(within);
  if (problem !== undefined) throw new LookupError(problem);
  const { store } = deps;
  const storeId = store.adapter.id;
  const limit = Math.min(
    MAX_LOOKUP_LIMIT,
    Math.max(1, Math.trunc(request.limit ?? DEFAULT_LOOKUP_LIMIT) || DEFAULT_LOOKUP_LIMIT),
  );

  const filter = within.length > 0 ? { within } : undefined;
  const [storeRevision, ...hitLists] = await Promise.all([
    store.adapter.revision(),
    ...searches.map((q) => store.adapter.search(q, SEARCH_DEPTH, filter)),
  ]);
  // A fact several searches found is read once.
  const reads = new Map<string, Promise<Fact | undefined>>();
  const read = (key: FactKey) => {
    let fact = reads.get(key);
    if (fact === undefined) {
      fact = store.adapter.getFact(key);
      reads.set(key, fact);
    }
    return fact;
  };
  const rankedLists = await Promise.all(
    hitLists.map(async (hits) =>
      (await Promise.all(hits.map((h) => read(h.key)))).filter((f): f is Fact => f !== undefined),
    ),
  );
  // What each search would report alone, in rank order: up to `limit` facts with a value, and the
  // placeholders and absent facts among its top `limit` hits.
  const picks = rankedLists.map((ranked) => pick(ranked, limit));
  const merged = merge(picks, limit);
  const facts = merged.map((m) => m.fact);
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
  // Every fact a search picked is checked, once, even one the merge cut: a search's gap is decided
  // from its own picks, as it would be alone. Only the merged facts are reported.
  const picked = new Map<string, Fact>();
  for (const own of picks) for (const f of own) if (!picked.has(f.key)) picked.set(f.key, f);
  const checked = new Map(
    await Promise.all(
      [...picked.values()].map(
        async (f) => [f.key as string, await verifyFact(f, verifyDeps, deadline)] as const,
      ),
    ),
  );
  const verdicts = facts.map((f) => checked.get(f.key) as Verdict);

  const attestExpires = new Map<string, string>();
  const results: LookupFact[] = [];
  const gaps: LookupGap[] = [];
  // A drifted derived fact is answered with its live value (step 3 of the pipeline) and repaired.
  const drifts: Drift[] = [];
  facts.forEach((fact, i) => {
    const verdict = verdicts[i] as Verdict;
    if (fact.state === "present" && isDrift(verdict)) {
      drifts.push({
        fact,
        liveValue: verdict.liveValue,
        source: verdict.source ?? unknownSource(fact),
        checked: { at: verdict.checkedAt, cached: verdict.cached },
      });
    }
  });
  const updates = await repairAll(drifts, deps, deadline, request.contributor);
  facts.forEach((fact, i) => {
    let verdict = verdicts[i] as Verdict;
    if (fact.state !== "present") {
      gaps.push({ key: fact.key, title: fact.title, state: fact.state, verdict });
      return;
    }
    let value = stripFootnotes(fact.value ?? "");
    let storeUpdate: StoreUpdate | undefined;
    if (isDrift(verdict)) {
      value = verdict.liveValue;
      storeUpdate = updates.get(fact.key) ?? WRITES_DISABLED;
      verdict = rederived(verdict);
      verdicts[i] = verdict;
    }
    const out: LookupFact = { key: fact.key, title: fact.title, value, verdict };
    if (storeUpdate) out.storeUpdate = storeUpdate;
    if (fact.attest) attestExpires.set(fact.key, fact.attest.expires);
    results.push(out);
  });
  const found = coverageOf(facts, verdicts);
  const day = today(deps.clock);

  // Each search as it would stand alone: its own picks, with their verdicts.
  const views = picks.map((own, s) => {
    const gapFact = own.find((f) => isGap(checked.get(f.key) as Verdict));
    const terms = gapTerms(searches[s] as string);
    return {
      query: searches[s] as string,
      // A search with no fact at all, or whose best-ranked unusable fact points at missing
      // knowledge, has a gap. A gap id is a hash of store and terms, so it is known before the gap
      // is recorded.
      gap: own.length === 0 || gapFact !== undefined,
      gapFact,
      terms,
      id: gapId(storeId, terms),
      unanswered: own.filter((f) => f.state !== "present").length,
    };
  });

  let research: LookupResult["research"];
  let researched: LookupFact[] = [];
  const writes: Array<Promise<unknown>> = [];
  const recorded = new Set<string>();
  // A gap research settled is settled for every search with the same terms.
  const settledGaps = new Set<string>();
  let first = true;
  for (const view of views) {
    if (!view.gap) continue;
    const { gapFact, terms, id } = view;
    const gap = {
      store: storeId,
      terms,
      ...(gapFact ? { concept: gapFact.concept, key: gapFact.key } : {}),
    };
    // Searches with the same terms are one gap, recorded once.
    const record = terms.length > 0 && !recorded.has(id);
    recorded.add(id);
    if (first && record && deps.research && gapFact) {
      // The gate looks the gap up, so it is recorded before research starts.
      await deps.state.recordGap(gap, day).catch(() => undefined);
      researched = await deps.research(
        { id, terms, concept: gapFact.concept, key: gapFact.key, title: gapFact.title },
        deadline,
      );
      if (researched.length > 0 && view.unanswered <= 1) settledGaps.add(id);
    } else if (record) {
      writes.push(deps.state.recordGap(gap, day));
    }
    first = false;
    // A query of stop words only has no terms to record, but still gets the directive.
    if (!settledGaps.has(id) && research === undefined) {
      research = {
        needed: true,
        gapId: id,
        directive: RESEARCH_DIRECTIVE,
        submitTool: "silica_submit",
        ...(several ? { query: view.query } : {}),
      };
    }
  }
  // The counters describe what the lookup found in the store; a fact research added is not one.
  writes.push(
    deps.state.count(counts(storeId, [...results, ...gaps], found, research !== undefined), day),
  );
  results.push(...researched);
  const coverage = researched.length > 0 && found === "not-covered" ? "partial" : found;

  // State is best effort: a failed write never fails the lookup.
  const settled = Promise.allSettled(writes).then(() => undefined);
  if (deps.defer) deps.defer(settled);
  else await settled;

  const nothing = rankedLists.every((ranked) => ranked.length === 0);
  const listed = nothing && deps.listed ? matchListedAll(searches, deps.listed) : [];
  const queries = several ? searchSummaries(views, merged) : undefined;
  const body = {
    store: storeId,
    storeRevision,
    facts: results,
    gaps,
    coverage,
    ...(listed.length > 0 ? { listed } : {}),
    ...(research ? { research } : {}),
    ...(queries ? { queries } : {}),
  };
  return {
    ...body,
    summary: renderLookup({ ...body, attestExpires }),
    capabilities: deps.capabilities,
  };
}

/**
 * What one search reports alone, in rank order: up to `limit` facts with a value, and the
 * placeholders and absent facts among its top `limit` hits.
 */
function pick(ranked: readonly Fact[], limit: number): Fact[] {
  const picked: Fact[] = [];
  let answered = 0;
  ranked.forEach((fact, rank) => {
    if (fact.state === "present") {
      if (answered++ < limit) picked.push(fact);
    } else if (rank < limit) {
      picked.push(fact);
    }
  });
  return picked;
}

/**
 * The picks of several searches as one list: round-robin by rank across the searches, the first
 * occurrence of a fact key winning, at most `limit` facts with a value and `limit` without, each
 * with the search that brought it. One search's pick comes back as it is.
 */
function merge(picks: readonly Fact[][], limit: number): Array<{ fact: Fact; from: number }> {
  const merged: Array<{ fact: Fact; from: number }> = [];
  const seen = new Set<string>();
  let answered = 0;
  let unanswered = 0;
  const depth = Math.max(0, ...picks.map((p) => p.length));
  for (let rank = 0; rank < depth; rank++) {
    for (const [from, own] of picks.entries()) {
      const fact = own[rank];
      if (fact === undefined || seen.has(fact.key)) continue;
      if (fact.state === "present" ? answered >= limit : unanswered >= limit) continue;
      if (fact.state === "present") answered++;
      else unanswered++;
      seen.add(fact.key);
      merged.push({ fact, from });
    }
  }
  return merged;
}

/** The facts each search brought (see {@link merge}), and its gap. */
function searchSummaries(
  views: ReadonlyArray<{ query: string; gap: boolean; id: string }>,
  merged: ReadonlyArray<{ fact: Fact; from: number }>,
): NonNullable<LookupResult["queries"]> {
  return views.map((v, s) => ({
    query: v.query,
    keys: merged.filter((m) => m.from === s).map((m) => m.fact.key),
    ...(v.gap ? { gapId: v.id } : {}),
  }));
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

type Drifted = Verdict & { liveValue: string };

function isDrift(verdict: Verdict): verdict is Drifted {
  return verdict.problem === "drifted" && verdict.liveValue !== undefined;
}

function unknownSource(fact: Fact): NonNullable<Verdict["source"]> {
  return { id: fact.sourceId ?? "source", resource: fact.sourceRef?.resource ?? fact.key };
}

/** The verdict of the live value: it was read from the source this call, so it is re-derived. */
function rederived(verdict: Drifted): Verdict {
  const { problem: _problem, liveValue: _liveValue, ...rest } = verdict;
  return {
    ...rest,
    level: "re-derived",
    verified: true,
    detail:
      "The store's text no longer matched the source, so this is the source's current text; whether the source itself is correct was not checked.",
  };
}

/** Proposes the repairs; a failure to do so is a `queued` update, never a failed lookup. */
async function repairAll(
  drifts: readonly Drift[],
  deps: LookupDeps,
  deadline: Deadline,
  contributor: string | undefined,
): Promise<Map<FactKey, StoreUpdate>> {
  if (drifts.length === 0 || deps.repair === undefined) return new Map();
  try {
    return await repairDrifted(
      drifts,
      {
        ...deps.repair,
        ...(contributor !== undefined && deps.repair.credit ? { contributor } : {}),
        store: deps.store.adapter.id,
        adapter: deps.store.adapter,
        write: deps.store.config.write,
        clock: deps.clock,
      },
      deadline,
    );
  } catch {
    return new Map(
      drifts.map((d) => [
        d.fact.key,
        { status: "queued", detail: "The store could not be updated now." } as StoreUpdate,
      ]),
    );
  }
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

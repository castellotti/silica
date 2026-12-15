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
import { type ListedCandidate, matchListed } from "./registry.ts";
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

/** Whether `concept` lies within one of `prefixes` (see {@link withinMatcher}). */
export function conceptWithin(concept: string, prefixes: readonly string[]): boolean {
  return withinMatcher(prefixes)(concept);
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

export interface LookupRequest {
  query: string;
  /** Store id, for the caller to resolve with {@link pickStore}. Default: the first store. */
  store?: string;
  limit?: number;
  /**
   * Concept-path prefixes the lookup is confined to (see {@link conceptWithin}): only facts of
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
 */
export async function lookup(
  request: LookupRequest,
  deps: LookupDeps,
  deadline: Deadline,
): Promise<LookupResult> {
  if (request.query.trim() === "") throw new LookupError("The query is empty.");
  const within = request.within ?? [];
  const problem = withinProblem(within);
  if (problem !== undefined) throw new LookupError(problem);
  const { store } = deps;
  const storeId = store.adapter.id;
  const limit = Math.min(
    MAX_LOOKUP_LIMIT,
    Math.max(1, Math.trunc(request.limit ?? DEFAULT_LOOKUP_LIMIT) || DEFAULT_LOOKUP_LIMIT),
  );

  const [storeRevision, hits] = await Promise.all([
    store.adapter.revision(),
    store.adapter.search(request.query, SEARCH_DEPTH, within.length > 0 ? { within } : undefined),
  ]);
  const ranked = (await Promise.all(hits.map((h) => store.adapter.getFact(h.key)))).filter(
    (f): f is Fact => f !== undefined,
  );
  // What is reported, in rank order: up to `limit` facts with a value, and the placeholders and
  // absent facts among the top `limit` hits.
  const facts: Fact[] = [];
  let answered = 0;
  ranked.forEach((fact, rank) => {
    if (fact.state === "present") {
      if (answered++ < limit) facts.push(fact);
    } else if (rank < limit) {
      facts.push(fact);
    }
  });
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

  let research: LookupResult["research"];
  let researched: LookupFact[] = [];
  const writes: Array<Promise<unknown>> = [];
  const gapFact = facts.find((_, i) => isGap(verdicts[i] as Verdict));
  if (facts.length === 0 || gapFact) {
    // The gap id is a hash of store and terms, so it is known before the gap is recorded. A query
    // of stop words only has no terms to record, but still gets the directive.
    const terms = gapTerms(request.query);
    const id = gapId(storeId, terms);
    const gap = {
      store: storeId,
      terms,
      ...(gapFact ? { concept: gapFact.concept, key: gapFact.key } : {}),
    };
    if (terms.length > 0 && deps.research && gapFact) {
      // The gate looks the gap up, so it is recorded before research starts.
      await deps.state.recordGap(gap, day).catch(() => undefined);
      researched = await deps.research(
        { id, terms, concept: gapFact.concept, key: gapFact.key, title: gapFact.title },
        deadline,
      );
    } else if (terms.length > 0) {
      writes.push(deps.state.recordGap(gap, day));
    }
    if (researched.length === 0 || gaps.length > 1) {
      research = {
        needed: true,
        gapId: id,
        directive: RESEARCH_DIRECTIVE,
        submitTool: "silica_submit",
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

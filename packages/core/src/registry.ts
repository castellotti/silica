// Knowing which stores exist (C.14), the parts that need no I/O: which stores a call is about,
// which listed stores a query may point at, and how the answers of several stores are combined.

import type {
  Coverage,
  ListedHint,
  LookupFact,
  LookupGap,
  LookupResult,
  LookupSearchSummary,
} from "./model.ts";
import { searchTerms } from "./query.ts";
import { oneLine, plural, renderListed, researchLine } from "./render.ts";

/** Where the stores a call is about came from, strongest first. */
export type ScopeSource = "argument" | "SILICA_STORE" | "project" | "registry" | "only-store";

/** The stores a call without an explicit store id is about. */
export interface Scope {
  ids: string[];
  source: ScopeSource;
}

export interface ScopeInput {
  /** `--store` or the `store` argument of a call. */
  argument?: string | undefined;
  /** The `SILICA_STORE` environment variable. */
  env?: string | undefined;
  /** The stores named by the project's `.silica.yaml`. */
  project?: readonly string[] | undefined;
  /** The registry's `active` store. */
  active?: string | undefined;
  /** Every store id of the instance. */
  stores: readonly string[];
}

/**
 * The default store(s): the explicit argument, then `SILICA_STORE`, then the project file, then the
 * registry's `active` store, then the only configured store. Undefined when none applies: the call
 * is then about every available store. Empty values count as absent.
 */
export function resolveScope(input: ScopeInput): Scope | undefined {
  if (input.argument) return { ids: [input.argument], source: "argument" };
  if (input.env) return { ids: [input.env], source: "SILICA_STORE" };
  if (input.project && input.project.length > 0) {
    return { ids: [...input.project], source: "project" };
  }
  if (input.active) return { ids: [input.active], source: "registry" };
  const only = input.stores[0];
  if (input.stores.length === 1 && only !== undefined) return { ids: [only], source: "only-store" };
  return undefined;
}

/** A directory entry as seen by a query: what to match and what to show. */
export interface ListedCandidate extends ListedHint {
  tags: readonly string[];
}

/** Most listed stores a result names. */
export const MAX_LISTED_HINTS = 3;

/**
 * The listed stores whose title, description or tags share at least half of the query's terms
 * (and at least one), best first. Listing is not access: nothing but the entry itself is read.
 */
export function matchListed(
  query: string,
  candidates: readonly ListedCandidate[],
  limit = MAX_LISTED_HINTS,
): ListedHint[] {
  const terms = [...new Set(searchTerms(query))];
  if (terms.length === 0) return [];
  const needed = Math.ceil(terms.length / 2);
  const scored: Array<{ hint: ListedHint; score: number }> = [];
  for (const { tags, ...hint } of candidates) {
    const text = [hint.title, hint.description ?? "", ...tags].join(" ");
    const have = new Set(searchTerms(text));
    const score = terms.filter((t) => have.has(t)).length;
    if (score >= needed) scored.push({ hint, score });
  }
  scored.sort((a, b) => b.score - a.score || (a.hint.id < b.hint.id ? -1 : 1));
  return scored.slice(0, limit).map((s) => s.hint);
}

/**
 * The listed stores that match any of several searches: those of the first search first, each
 * store once, at most `limit`. One search gives what {@link matchListed} gives.
 */
export function matchListedAll(
  queries: readonly string[],
  candidates: readonly ListedCandidate[],
  limit = MAX_LISTED_HINTS,
): ListedHint[] {
  const hints = new Map<string, ListedHint>();
  for (const query of queries) {
    for (const hint of matchListed(query, candidates, limit)) {
      if (!hints.has(hint.id)) hints.set(hint.id, hint);
    }
  }
  return [...hints.values()].slice(0, limit);
}

/** What a search across several stores returns. */
export interface CrossLookupResult {
  /** Each store searched, in id order. */
  stores: Array<{ id: string; revision: string; coverage: Coverage; facts: number }>;
  /** The hits of every store, one store after another by rank, each labelled with its store. */
  facts: Array<LookupFact & { store: string }>;
  /** The known gaps of every store, in store order, each labelled with its store. */
  gaps: Array<LookupGap & { store: string }>;
  coverage: Coverage;
  /** Listed stores that match the query, when no searched store had a fact for it. */
  listed?: ListedHint[];
  /** Stores that could not be searched (the others were); present only when there are some. */
  skipped?: Array<{ id: string; error: string }>;
  /** The full result of each store that had facts, or that needs research. */
  results: LookupResult[];
  /** Each store's searches, when the lookup ran several (see {@link LookupResult.queries}). */
  queries?: Array<LookupSearchSummary & { store: string }>;
  /** Plain-text rendering of everything above. */
  summary: string;
  capabilities: LookupResult["capabilities"];
}

/**
 * Combines per-store lookups. Hits are interleaved by rank (the first hit of each store, then the
 * second of each, …) because relevance scores of different stores are not comparable.
 */
export function mergeLookups(
  results: readonly LookupResult[],
  listed: readonly ListedHint[],
  capabilities: LookupResult["capabilities"],
  skipped: ReadonlyArray<{ id: string; error: string }> = [],
): CrossLookupResult {
  const sorted = [...results].sort((a, b) => (a.store < b.store ? -1 : a.store > b.store ? 1 : 0));
  const facts: CrossLookupResult["facts"] = [];
  const depth = Math.max(0, ...sorted.map((r) => r.facts.length));
  for (let rank = 0; rank < depth; rank++) {
    for (const r of sorted) {
      const fact = r.facts[rank];
      if (fact) facts.push({ ...fact, store: r.store });
    }
  }
  const gaps = sorted.flatMap((r) => r.gaps.map((g) => ({ ...g, store: r.store })));
  // A store with only known gaps still has something to say: its summary lists them.
  const answering = sorted.filter((r) => r.facts.length > 0 || r.gaps.length > 0);
  const coverage: Coverage =
    answering.length === 0 || answering.every((r) => r.coverage === "not-covered")
      ? "not-covered"
      : answering.every((r) => r.coverage === "covered")
        ? "covered"
        : "partial";
  const hints = answering.length === 0 ? [...listed] : [];
  const names = sorted.map((r) => oneLine(r.store)).join(", ");
  const count = facts.length;
  const lines = [
    `Silica searched ${plural(sorted.length, "store")} (${names}): ` +
      `${plural(count, "fact")}, ${gaps.length > 0 ? `${plural(gaps.length, "known gap")}, ` : ""}` +
      `coverage ${coverage}.`,
  ];
  for (const r of answering) lines.push("", r.summary.trimEnd());
  if (answering.length === 0) {
    lines.push("", "No facts in these stores match the query.");
    // Every store recorded its own gap; one directive is enough to act on.
    const first = sorted.find((r) => r.research);
    if (first?.research) {
      lines.push("", researchLine(first.research));
    }
  }
  lines.push(...renderListed(hints));
  for (const s of skipped) {
    lines.push("", `Not searched: ${oneLine(s.id)} (${oneLine(s.error)})`);
  }
  const out: CrossLookupResult = {
    stores: sorted.map((r) => ({
      id: r.store,
      revision: r.storeRevision,
      coverage: r.coverage,
      facts: r.facts.length,
    })),
    facts,
    gaps,
    coverage,
    results: sorted.filter((r) => r.facts.length > 0 || r.gaps.length > 0 || r.research),
    summary: `${lines.join("\n")}\n`,
    capabilities,
  };
  if (hints.length > 0) out.listed = hints;
  const queries = sorted.flatMap((r) => (r.queries ?? []).map((q) => ({ store: r.store, ...q })));
  if (queries.length > 0) out.queries = queries;
  if (skipped.length > 0) out.skipped = skipped.map((s) => ({ ...s }));
  return out;
}

// Lexical search over facts: stop words, light stemming, alias expansion and BM25 ranking with
// per-field weights. Pure and deterministic; the index is rebuilt whenever the store changes.

import {
  type FactHit,
  type FactKey,
  MAX_QUERY_TERMS,
  normalise,
  type SearchFilter,
  stripFootnotes,
  searchTerms as terms,
  withinMatcher,
} from "@castellotti/core";
import type { Concept } from "./concept.ts";

/** Most hits returned by one search. */
export const MAX_SEARCH_LIMIT = 100;

const K1 = 1.2;
const B = 0.75;
/** Weight of query terms added by alias expansion, relative to the terms the caller typed. */
const EXPANSION_WEIGHT = 0.5;

/**
 * A fact that has a value but no verification mode cannot be checked, so it ranks at half the
 * score it earns. A placeholder or absent fact is not that: it has no value to be unverifiable, and
 * is reported as a known gap, so it keeps its full score and can be seen as one.
 */
const UNVERIFIABLE_FACTOR = 0.5;

/** Field weights: a term in a concept title counts three times as much as one in a fact value. */
const WEIGHTS = { title: 3, aliases: 3, heading: 2, tags: 2, description: 1, value: 1 } as const;

interface Doc {
  key: FactKey;
  /** The fact's concept id, for a `within` filter. */
  concept: string;
  /** Weighted term frequencies. */
  tf: Map<string, number>;
  /** Weighted length. */
  length: number;
  /** Multiplies the score: 1, or {@link UNVERIFIABLE_FACTOR} for a valued fact with no mode. */
  factor: number;
}

interface Alias {
  /** Alias terms, in order. */
  phrase: string[];
  /** Terms added to a query that contains the alias: the concept title's. */
  expansion: string[];
}

export class SearchIndex {
  readonly #docs: Doc[] = [];
  readonly #df = new Map<string, number>();
  readonly #aliases: Alias[] = [];
  readonly #avgLength: number;

  constructor(concepts: Iterable<Concept>) {
    for (const concept of concepts) {
      // Concept-level fields are shared by every fact of the concept: tokenise them once.
      const shared = weighted([
        [concept.title, WEIGHTS.title],
        [concept.aliases.join(" "), WEIGHTS.aliases],
        [concept.tags.join(" "), WEIGHTS.tags],
        [concept.description ?? "", WEIGHTS.description],
      ]);
      const expansion = terms(concept.title);
      for (const alias of concept.aliases) {
        const phrase = terms(alias);
        if (phrase.length > 0) this.#aliases.push({ phrase, expansion });
      }
      for (const fact of concept.facts) {
        const at = fact.at;
        const heading =
          "section" in at
            ? at.section
            : "codeblock" in at
              ? at.codeblock.section
              : "field" in at
                ? at.field.replace(/[_-]/g, " ")
                : "";
        const own = weighted([
          [heading, WEIGHTS.heading],
          [fact.value === undefined ? "" : normalise(stripFootnotes(fact.value)), WEIGHTS.value],
        ]);
        const unverifiable = fact.mode === undefined && fact.state === "present";
        this.#add(fact.key, concept.id, shared, own, unverifiable ? UNVERIFIABLE_FACTOR : 1);
      }
    }
    const total = this.#docs.reduce((sum, d) => sum + d.length, 0);
    this.#avgLength = this.#docs.length === 0 ? 1 : Math.max(total / this.#docs.length, 1);
  }

  get size(): number {
    return this.#docs.length;
  }

  #add(key: FactKey, concept: string, shared: Weighted, own: Weighted, factor: number): void {
    const tf = new Map(shared.tf);
    for (const [t, w] of own.tf) tf.set(t, (tf.get(t) ?? 0) + w);
    for (const t of tf.keys()) this.#df.set(t, (this.#df.get(t) ?? 0) + 1);
    this.#docs.push({ key, concept, tf, length: shared.length + own.length, factor });
  }

  /** Query terms with their weights: the caller's terms, plus alias expansions at a lower weight. */
  #queryTerms(query: string): Map<string, number> {
    const typed = terms(query).slice(0, MAX_QUERY_TERMS);
    const out = new Map<string, number>();
    for (const t of typed) out.set(t, 1);
    for (const alias of this.#aliases) {
      if (!containsPhrase(typed, alias.phrase)) continue;
      for (const t of alias.expansion) {
        if (!out.has(t)) out.set(t, EXPANSION_WEIGHT);
      }
    }
    return out;
  }

  /**
   * Facts ranked by score, best first; ties broken by key. Only facts that match a term, and with
   * `filter.within`, only facts of concepts within it.
   */
  search(query: string, limit: number, filter?: SearchFilter): FactHit[] {
    const n = Math.min(Math.floor(limit), MAX_SEARCH_LIMIT);
    if (!(n > 0)) return [];
    const q = this.#queryTerms(query);
    if (q.size === 0) return [];
    // The filter only removes candidates. Document frequency and average length stay those of the
    // whole store, so a fact scores the same with and without a filter and an answer within a scope
    // ranks as it would in the whole store.
    const within = filter?.within;
    const inScope = within !== undefined && within.length > 0 ? withinMatcher(within) : undefined;
    const total = this.#docs.length;
    // A term's weight and inverse document frequency are the same for every doc.
    const scored = [...q].map(([t, weight]) => {
      const df = this.#df.get(t) ?? 0;
      return { t, weight, idf: Math.log(1 + (total - df + 0.5) / (df + 0.5)) };
    });
    const hits: FactHit[] = [];
    for (const doc of this.#docs) {
      if (inScope !== undefined && !inScope(doc.concept)) continue;
      const norm = K1 * (1 - B + (B * doc.length) / this.#avgLength);
      let score = 0;
      for (const { t, weight, idf } of scored) {
        const tf = doc.tf.get(t);
        if (tf === undefined) continue;
        score += weight * idf * ((tf * (K1 + 1)) / (tf + norm));
      }
      if (score > 0) hits.push({ key: doc.key, score: score * doc.factor });
    }
    hits.sort((a, b) => b.score - a.score || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return hits.slice(0, n);
  }
}

/** Weighted term frequencies and weighted length of some texts. */
interface Weighted {
  tf: Map<string, number>;
  length: number;
}

function weighted(fields: Array<[text: string, weight: number]>): Weighted {
  const tf = new Map<string, number>();
  let length = 0;
  for (const [text, weight] of fields) {
    for (const t of terms(text)) {
      tf.set(t, (tf.get(t) ?? 0) + weight);
      length += weight;
    }
  }
  return { tf, length };
}

function containsPhrase(words: string[], phrase: string[]): boolean {
  outer: for (let i = 0; i + phrase.length <= words.length; i++) {
    for (let j = 0; j < phrase.length; j++) {
      if (words[i + j] !== phrase[j]) continue outer;
    }
    return true;
  }
  return false;
}

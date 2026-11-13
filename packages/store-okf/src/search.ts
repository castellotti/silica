// Lexical search over facts: stop words, light stemming, alias expansion and BM25 ranking with
// per-field weights. Pure and deterministic; the index is rebuilt whenever the store changes.

import { type FactHit, type FactKey, normalise, stripFootnotes } from "@silica/core";
import type { Concept } from "./concept.ts";

/** Most query terms considered; the rest of a long query is ignored. */
export const MAX_QUERY_TERMS = 64;
/** Most hits returned by one search. */
export const MAX_SEARCH_LIMIT = 100;

const K1 = 1.2;
const B = 0.75;
/** Weight of query terms added by alias expansion, relative to the terms the caller typed. */
const EXPANSION_WEIGHT = 0.5;

/** Field weights: a term in a concept title counts three times as much as one in a fact value. */
const WEIGHTS = { title: 3, aliases: 3, heading: 2, tags: 2, description: 1, value: 1 } as const;

const STOP_WORDS: ReadonlySet<string> = new Set(
  (
    "a about above after again all also am an and any are as at be because been before being " +
    "below between both but by can could did do does doing down during each few for from " +
    "further had has have having he her here hers him his how i if in into is it its itself just " +
    "me more most my no nor not now of off on once only or other our ours out over own same she " +
    "should so some such than that the their theirs them then there these they this those " +
    "through to too under until up very was we were what when where which while who whom why " +
    "will with would you your yours"
  ).split(" "),
);

const WORD = /[\p{L}\p{N}]+/gu;

/** Lowercased, stemmed index terms of a text, stop words removed, in order. */
export function terms(text: string): string[] {
  const out: string[] = [];
  for (const [word] of text.normalize("NFKC").toLowerCase().matchAll(WORD)) {
    if (STOP_WORDS.has(word)) continue;
    if (word.length < 2 && !/\p{N}/u.test(word)) continue;
    out.push(stem(word));
  }
  return out;
}

const VOWEL = /[aeiouy]/;

/**
 * A light English stemmer: plural `-s`/`-es`/`-ies`, then `-ing`/`-ed` (undoubling a final
 * consonant), then a final `-e`, so `make`, `makes` and `making` share a stem. A suffix is removed
 * only if what remains has at least two letters and a vowel. Words with digits are left as they
 * are.
 */
export function stem(word: string): string {
  if (/\d/.test(word)) return word;
  let w = word;
  if (w.length > 4 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
  else if (w.length > 4 && /(?:ss|x|ch|sh|z)es$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !/(?:ss|us|is)$/.test(w)) w = w.slice(0, -1);
  for (const suffix of ["ing", "ed"]) {
    const base = w.slice(0, -suffix.length);
    if (w.endsWith(suffix) && base.length >= 2 && VOWEL.test(base)) {
      w = /([^aeiouylsz])\1$/.test(base) ? base.slice(0, -1) : base;
      break;
    }
  }
  if (w.length > 2 && w.endsWith("e") && VOWEL.test(w.slice(0, -1))) w = w.slice(0, -1);
  return w;
}

interface Doc {
  key: FactKey;
  /** Weighted term frequencies. */
  tf: Map<string, number>;
  /** Weighted length. */
  length: number;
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
        this.#add(fact.key, shared, own);
      }
    }
    const total = this.#docs.reduce((sum, d) => sum + d.length, 0);
    this.#avgLength = this.#docs.length === 0 ? 1 : Math.max(total / this.#docs.length, 1);
  }

  get size(): number {
    return this.#docs.length;
  }

  #add(key: FactKey, shared: Weighted, own: Weighted): void {
    const tf = new Map(shared.tf);
    for (const [t, w] of own.tf) tf.set(t, (tf.get(t) ?? 0) + w);
    for (const t of tf.keys()) this.#df.set(t, (this.#df.get(t) ?? 0) + 1);
    this.#docs.push({ key, tf, length: shared.length + own.length });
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

  /** Facts ranked by score, best first; ties broken by key. Only facts that match a term. */
  search(query: string, limit: number): FactHit[] {
    const n = Math.min(Math.floor(limit), MAX_SEARCH_LIMIT);
    if (!(n > 0)) return [];
    const q = this.#queryTerms(query);
    if (q.size === 0) return [];
    const total = this.#docs.length;
    // A term's weight and inverse document frequency are the same for every doc.
    const scored = [...q].map(([t, weight]) => {
      const df = this.#df.get(t) ?? 0;
      return { t, weight, idf: Math.log(1 + (total - df + 0.5) / (df + 0.5)) };
    });
    const hits: FactHit[] = [];
    for (const doc of this.#docs) {
      const norm = K1 * (1 - B + (B * doc.length) / this.#avgLength);
      let score = 0;
      for (const { t, weight, idf } of scored) {
        const tf = doc.tf.get(t);
        if (tf === undefined) continue;
        score += weight * idf * ((tf * (K1 + 1)) / (tf + norm));
      }
      if (score > 0) hits.push({ key: doc.key, score });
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

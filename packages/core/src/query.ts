// Query terms: the tokeniser shared by store search and gap records. Lowercased words, stop words
// removed, lightly stemmed. Pure and deterministic.

import { sha256Hex } from "./hash.ts";

/** Most query terms considered; the rest of a long query is ignored. */
export const MAX_QUERY_TERMS = 64;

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

/** Lowercased, stemmed terms of a text, stop words removed, in order. */
export function searchTerms(text: string): string[] {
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

// A UTC offset written right after a time: `Z`, `+02:00`, `-0500`. Never `+12` or ` -20`: a sign
// and two digits after a space are a number in the question (`score 3:45 +12`).
const OFFSET = "(?:[Zz]|[+-]\\d{2}:\\d{2}|[+-]\\d{4})";
const CLOCK = "\\d{1,2}:\\d{2}(?::\\d{2}(?:[.,]\\d+)?)?";

/**
 * Moments finer than a day: ISO date-times (`2026-11-14T12:10:00Z`, `2026-11-14 12:10`, and the
 * compact `20261114T121000Z`), times of day (`12:10`, `9:30:15.5`, `9:30 pm`) and `9am`. A gap
 * record keeps no time, and the pieces of one (`14t12`, `00z`) are not words worth keeping.
 */
const MOMENTS = new RegExp(
  [
    `\\b\\d{4}-\\d{2}-\\d{2}[Tt ]${CLOCK}${OFFSET}?`,
    `\\b\\d{8}[Tt]\\d{4,6}(?:[.,]\\d+)?${OFFSET}?`,
    `\\b${CLOCK}(?:[ \\t]?[ap]\\.?m\\.?\\b|${OFFSET}(?![\\p{L}\\p{N}]))?`,
    `\\b\\d{1,2}[ \\t]?[ap]\\.?m\\b\\.?`,
  ].join("|"),
  "giu",
);

/**
 * The terms a gap record keeps for a query: its search terms without any moment finer than a day,
 * deduplicated and sorted, so the wording and word order of a question are not kept and identical
 * gaps collapse. Store search tokenises the whole query and is not affected.
 */
export function gapTerms(query: string): string[] {
  const text = query.normalize("NFKC").replace(MOMENTS, " ");
  return [...new Set(searchTerms(text).slice(0, MAX_QUERY_TERMS))].sort();
}

/** The id of a gap: a hash of the store and its terms. */
export function gapId(store: string, terms: readonly string[]): string {
  return `gap-${sha256Hex(`${store}\u0000${terms.join("\u0000")}`).slice(0, 16)}`;
}

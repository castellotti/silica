// The fact model: what a fact is, where it lives in a concept, and how it is checked.

import type { StoreListing } from "./config.ts";

/** `<concept-id>#<fact-id>`. Build and take apart with `formatFactKey` / `parseFactKey`. */
export type FactKey = `${string}#${string}`;

/** Where a fact lives inside a concept. Exactly one form. */
export type Locus =
  | { section: string }
  | { field: string }
  | { codeblock: { section: string; index: number } }
  | { body: true };

/**
 * The three locus states. They drive different actions and must never be collapsed:
 * `absent` (the locus does not exist), `placeholder` (it holds {@link PLACEHOLDER}), `present`.
 */
export type LocusState = "absent" | "placeholder" | "present";

/** Sentinel value of a locus that exists but whose fact has not been found yet. */
export const PLACEHOLDER = "_Not found._";

export type SourceKind = "file" | "git" | "http" | "attested";

/** Machine recipe for fetching a source. Locations only, never credentials. */
export type SourceRecipe =
  | { kind: "file"; path: string }
  | { kind: "git"; repo: string; ref?: string; path: string }
  | { kind: "http"; url: string }
  | { kind: "attested" };

/** How to extract the relevant region from fetched source text. No extractor uses line numbers. */
export type Extract =
  | { kind: "whole" }
  | { kind: "md-section"; heading: string; level?: number }
  | { kind: "md-codeblock"; heading: string; index: number }
  | { kind: "json-pointer"; pointer: string }
  | { kind: "text-between"; start: string; end: string }
  | { kind: "regex"; pattern: string; group?: number; flags?: string };

export const FACT_MODES = ["derived", "pinned", "attested"] as const;

/** The strongest check a fact supports. */
export type FactMode = (typeof FACT_MODES)[number];

/** Hash of the normalised extracted source region at the last successful check. */
export interface Pin {
  sha256: string;
  rev?: string;
  at: string;
  /**
   * Fingerprint of the fact when it was pinned (`factFingerprint`: value, source recipe,
   * extractor, mode). The verifier answers `unchanged` without comparing text only while it
   * still matches, so an edited value, recipe or extractor is re-checked.
   */
  fact?: string;
}

export interface Attest {
  /** `human:<id>` */
  by: string;
  at: string;
  expires: string;
  /**
   * Where the person said it, as the client names it: a URL or an opaque reference, one line. It
   * is never fetched: it is provenance, not a source.
   */
  ref?: string;
  /** The person's own words, verbatim, when the fact's value is not already them. */
  said?: string;
}

/**
 * An attestation without its time, which differs on every submission: two attestations with the
 * same person, end and provenance are the same, and a renewed or corrected one is not.
 */
export function attestWithoutTime(attest: Attest): Omit<Attest, "at"> {
  const { at: _at, ...rest } = attest;
  return rest;
}

/**
 * The time a clock gives, or an invalid date when it cannot be read: a broken clock must not fail a
 * lookup or a check, and no attestation is shown as lapsing against an invalid date.
 */
export function timeOf(clock: { now(): Date }): Date {
  try {
    return clock.now();
  } catch {
    return new Date(Number.NaN);
  }
}

/** An attestation that lapses within this many days is shown as lapsing soon. */
export const LAPSING_DAYS = 30;

/**
 * Whole days, rounded up, until an attestation lapses (at the start of its `expires` date, UTC, as
 * verification reads it); undefined once it has lapsed or when the date cannot be read.
 */
export function daysToLapse(expires: string, now: Date): number | undefined {
  const left = Date.parse(expires) - now.getTime();
  return Number.isFinite(left) && left > 0 ? Math.ceil(left / 86_400_000) : undefined;
}

/**
 * What a lookup or verify result says of a fact's attestation: nothing for a fact not attested.
 * A current attestation of a fact served as attested that lapses within {@link LAPSING_DAYS} also
 * says in how many days.
 */
export function attestFields(
  fact: Fact,
  now: Date,
): Pick<LookupFact, "attestExpires" | "attestRef" | "attestLapsesInDays"> {
  if (fact.attest === undefined) return {};
  const { expires, ref } = fact.attest;
  const days = daysToLapse(expires, now);
  return {
    attestExpires: expires,
    ...(ref !== undefined ? { attestRef: ref } : {}),
    ...(days !== undefined && days <= LAPSING_DAYS && servedAttested(fact)
      ? { attestLapsesInDays: days }
      : {}),
  };
}

/**
 * Whether a fact is served as attested while its attestation holds: in attested mode, with a value
 * and a source, as verification requires before it reads the attestation.
 */
function servedAttested(fact: Fact): boolean {
  return fact.mode === "attested" && fact.state === "present" && fact.source !== undefined;
}

/** How a store's attested facts stand: current, lapsing within {@link LAPSING_DAYS}, lapsed. */
export interface AttestationCounts {
  /** Facts in attested mode. */
  attested: number;
  /** Current, but lapsing within {@link LAPSING_DAYS}. */
  lapsing: number;
  /**
   * Lapsed, with no readable attestation, or with no value or source: served as unverified until a
   * person renews or repairs them.
   */
  lapsed: number;
}

/** Counts the attested facts among `facts` by how close they are to lapsing. */
export function attestationCounts(facts: Iterable<Fact>, now: Date): AttestationCounts {
  const counts: AttestationCounts = { attested: 0, lapsing: 0, lapsed: 0 };
  for (const fact of facts) {
    if (fact.mode !== "attested") continue;
    counts.attested++;
    const days =
      fact.attest === undefined || !servedAttested(fact)
        ? undefined
        : daysToLapse(fact.attest.expires, now);
    if (days === undefined) counts.lapsed++;
    else if (days <= LAPSING_DAYS) counts.lapsing++;
  }
  return counts;
}

/** Longest `Attest.ref`. */
export const MAX_ATTEST_REF = 500;
/** Longest `Attest.said`. */
export const MAX_ATTEST_SAID = 2000;

/** One entry of `x-silica.facts`. */
export interface FactSpec {
  id: string;
  at: Locus;
  source?: string;
  mode?: FactMode;
  extract?: Extract;
  pin?: Pin;
  attest?: Attest;
}

/** The `x-silica` frontmatter block, version 1. */
export interface XSilica {
  v: 1;
  sources: Record<string, SourceRecipe>;
  facts: FactSpec[];
  /** Present on a directory concept: the store it lists. */
  store?: StoreListing;
}

/** Human-followable provenance: an OKF `sources[]` entry. */
export interface SourceRef {
  id: string;
  resource: string;
  title?: string;
}

/** A fact as served by a store adapter. */
export interface Fact {
  key: FactKey;
  concept: string;
  id: string;
  /** Title of the concept (OKF `title`), for display. */
  title: string;
  at: Locus;
  state: LocusState;
  /** The current locus value. Present only when `state` is `present`. */
  value?: string;
  sourceId?: string;
  source?: SourceRecipe;
  sourceRef?: SourceRef;
  mode?: FactMode;
  extract?: Extract;
  pin?: Pin;
  attest?: Attest;
  /**
   * Set when the fact's entry is an error only because it is `pinned` and has no pin: what the
   * entry says. The fact is served unverified (no mode); `silica pin` uses this to restore the pin.
   */
  unpinned?: Pick<Fact, "sourceId" | "source" | "sourceRef" | "mode" | "extract">;
}

export const LEVELS = [
  "re-derived",
  "unchanged",
  "terms-present",
  "attested",
  "unverified",
] as const;

export type Level = (typeof LEVELS)[number];

/** Levels that count as verified. */
export const VERIFIED_LEVELS: readonly Level[] = ["re-derived", "unchanged"];

export const PROBLEMS = [
  "drifted",
  "stale",
  "expired",
  "source-unreachable",
  "source-not-allowed",
  "no-source",
  "extract-failed",
  "not-covered",
  "deadline",
] as const;

export type Problem = (typeof PROBLEMS)[number];

/** The result of checking one fact on one call. */
export interface Verdict {
  level: Level;
  /** True only for `re-derived` and `unchanged`. */
  verified: boolean;
  problem?: Problem;
  /** One plain sentence, including what was not checked. */
  detail: string;
  source?: { id: string; resource: string; rev?: string };
  checkedAt: string;
  cached: boolean;
  missingTerms?: string[];
  /** Present when `problem` is `drifted`. */
  liveValue?: string;
}

export type StoreUpdateStatus = "pr-opened" | "merged" | "recipe" | "queued" | "disabled";

/**
 * One step a client with its own forge tools performs to make a store change. Paths are
 * repository-relative; `content` is the whole new file.
 */
export type RecipeOp =
  | { op: "create_branch"; branch: string; from: string }
  | { op: "create_or_update_file"; branch: string; path: string; content: string; message: string }
  | { op: "create_pull_request"; head: string; base: string; title: string; body: string };

export interface StoreUpdate {
  status: StoreUpdateStatus;
  url?: string;
  detail?: string;
  /** For status `recipe`: the steps to take, in order. */
  recipe?: RecipeOp[];
}

export interface LookupFact {
  key: FactKey;
  title: string;
  value: string;
  verdict: Verdict;
  storeUpdate?: StoreUpdate;
  /** For an attested fact: when its attestation expires. */
  attestExpires?: string;
  /** For an attested fact: where the person said it, when the attestation records it. */
  attestRef?: string;
  /** For a current attestation that lapses within {@link LAPSING_DAYS}: in how many days. */
  attestLapsesInDays?: number;
}

/**
 * A fact among the top hits of a lookup that has no value in the store (its place holds the
 * placeholder, or does not exist). It is not an answer and takes no answer slot; it tells the
 * caller what the store knows it lacks.
 */
export interface LookupGap {
  key: FactKey;
  title: string;
  state: Exclude<LocusState, "present">;
  verdict: Verdict;
}

/** Whether a lookup's facts are checked: see `coverageOf` in the pipeline. */
export type Coverage = "covered" | "partial" | "not-covered";

/**
 * A store that a directory lists but this instance cannot serve (it is not cloned, or not
 * reachable). Listing is not access: this says the store exists and what it takes to read it.
 */
export interface ListedHint {
  id: string;
  title: string;
  description?: string;
  /** What reading the store takes, in the words of the directory entry. */
  access: string;
  audience: "public" | "restricted";
  remote: string;
}

export interface LookupResult {
  store: string;
  storeRevision: string;
  /** Answers: facts with a value, best first, at most `limit`. */
  facts: LookupFact[];
  /** Known gaps among the top `limit` hits, in rank order. */
  gaps: LookupGap[];
  coverage: Coverage;
  /** Listed stores that match the query, when no available store had a fact for it. */
  listed?: ListedHint[];
  research?: {
    needed: true;
    gapId: string;
    directive: string;
    submitTool: "silica_submit";
    /** The search whose gap this is, when the lookup ran several. */
    query?: string;
  };
  /**
   * Each search of a lookup that ran several, in the order given: the keys of the facts and gaps
   * it brought (a fact two searches found counts for the one that brought it first in the
   * merge), and the gap it recorded, if it found nothing usable. Absent for one search.
   */
  queries?: LookupSearchSummary[];
  /** Plain-text rendering of everything above. */
  summary: string;
  capabilities: { llm: boolean; write: string };
}

/** One search of a lookup that ran several (see {@link LookupResult.queries}). */
export interface LookupSearchSummary {
  query: string;
  keys: string[];
  gapId?: string;
}

/** A proposed change to one fact, computed in code and turned into file edits by the store. */
export interface ChangeSet {
  store: string;
  concept: string;
  op: "update-fact" | "create-fact" | "create-concept";
  fact: FactSpec;
  /** The new locus value. */
  value: string;
  /** Source to add to `sources[]` and `x-silica.sources` (merge-only). */
  source?: SourceRef & { recipe: SourceRecipe };
  /** Frontmatter for a new concept (`op: create-concept`). */
  newConcept?: { type: string; title: string; description?: string; tags?: string[] };
  gapId?: string;
  /** Contributor label. Allowed only under `attribution: credit`. */
  contributor?: string;
  /**
   * Timestamps to write into the concept: `generated` and/or `verified` (Silica's own latest
   * entry is replaced, never appended). Absent: neither key is touched, so a change that only
   * records a pin leaves them alone.
   */
  stamp?: { by: string; at: string; generated?: boolean; verified?: boolean };
  /** An entry for the store's `log.md` (newest first, grouped by the date of `stamp.at`). */
  log?: { kind: "Creation" | "Update"; text: string };
  /**
   * Managed keys to remove from the fact's entry (`op: update-fact`): a promoted fact drops the
   * attestation it rested on, and a fact that is no longer pinned its pin.
   */
  unset?: Array<"extract" | "pin" | "attest">;
  /**
   * Cite `source` at the locus even when it already holds the value: a fact that now rests on the
   * source names it, where the locus can carry a reference.
   */
  cite?: boolean;
  /**
   * A source id the locus stops citing: the fact's old source, when the fact now rests on
   * another. Its footnote definition goes too once nothing in the file refers to it; its
   * `sources[]` entry stays (merge-only).
   */
  uncite?: string;
}

/** Full new content of one file. `previous` is null when the file is created. */
export interface FileEdit {
  path: string;
  previous: string | null;
  next: string;
}

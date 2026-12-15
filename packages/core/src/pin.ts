// Pin computation: the one place that builds a pin from a fact and its fetched source. Every
// writer (the pin command, the generator, repair, submit) uses it, so every pin carries
// `pin.fact` and a pin is never written for a claim the source does not support.

import { type ExtractOptions, extract } from "./extract.ts";
import type { Fact, Pin } from "./model.ts";
import { contentHash, normalise } from "./normalise.ts";
import { checkTerms } from "./terms.ts";
import { claimedText, derivedMatch, factFingerprint } from "./verify.ts";

/** Why a fact was not pinned. */
export type PinRefusal =
  | "no-value" // the locus holds a placeholder or does not exist
  | "no-mode" // the fact names no verification mode
  | "attested" // attested facts are not pinned: they are not checked against a source
  | "no-source" // no source recipe, or an attested one
  | "no-extractor"
  | "extract-failed"
  | "differs" // a derived fact whose value is not the source region
  | "no-terms" // a pinned fact with nothing checkable in it
  | "terms-missing"
  | "terms-truncated"
  | "no-fingerprint"; // the fact holds something that is not plain data

export interface PinRequest {
  fact: Fact;
  /** Revision the source text was fetched at. */
  rev: string;
  /** The fetched source text. */
  text: string;
  /** Time of the pin. */
  now: Date;
  extractOptions: ExtractOptions;
}

export interface PinTermCheck {
  /** How many checkable terms the fact value has. */
  terms: number;
  missing: string[];
}

export type PinResult =
  | {
      ok: true;
      pin: Pin;
      /** The term check of a `pinned` fact; absent for a `derived` fact. */
      termCheck?: PinTermCheck;
    }
  | {
      ok: false;
      reason: PinRefusal;
      detail: string;
      termCheck?: PinTermCheck;
      /** For `differs`: the live source region. */
      liveValue?: string;
    };

function refuse(reason: PinRefusal, detail: string): PinResult {
  return { ok: false, reason, detail };
}

/**
 * Builds the pin of a fact from the source text it cites: `sha256` of the normalised extracted
 * region, the source revision, the time, and `fact`, the fact's fingerprint.
 *
 * - A `derived` fact is pinned only if its value equals the region exactly (it would otherwise
 *   be reported as drifted); the pin then lets a later check skip the fetch while the source has
 *   not moved. When the value equals the region only with the source's own footnotes stripped
 *   (see `derivedMatch`), `sha256` is of that form, the text the value is.
 * - A `pinned` fact is pinned only if it has at least one checkable term and every term occurs in
 *   the region. That is the strongest statement a prose fact supports, so a pin is never
 *   written for a claim that already fails it.
 *
 * Pure: the caller fetched the text.
 */
export function buildPin(request: PinRequest): PinResult {
  const { fact } = request;
  if (fact.state !== "present" || fact.value === undefined) {
    return refuse(
      "no-value",
      `The fact ${fact.state === "placeholder" ? "is a placeholder" : "does not exist"}, so there is nothing to pin.`,
    );
  }
  if (fact.mode === undefined) return refuse("no-mode", "The fact names no verification mode.");
  if (fact.mode === "attested") {
    return refuse(
      "attested",
      "An attested fact is not checked against a source, so it has no pin.",
    );
  }
  if (fact.source === undefined || fact.source.kind === "attested") {
    return refuse("no-source", "The fact names no source recipe it could be pinned to.");
  }
  if (fact.extract === undefined) {
    return refuse("no-extractor", "The fact names no extractor, so the source region is unknown.");
  }
  const extracted = extract(fact.extract, request.text, request.extractOptions);
  if (!extracted.ok) {
    return refuse(
      "extract-failed",
      `The source region could not be extracted (${extracted.code}): ${extracted.message}.`,
    );
  }
  const region = normalise(extracted.value);
  const claimed = claimedText(fact.value);
  const print = factFingerprint(fact);
  if (print === undefined) {
    return refuse("no-fingerprint", "The fact holds something that is not plain data.");
  }
  const matched = fact.mode === "derived" ? derivedMatch(claimed, extracted.value, region) : region;
  const pin: Pin = {
    sha256: contentHash(matched ?? region),
    rev: request.rev,
    // OKF timestamps are quoted ISO 8601 with an offset; whole seconds are enough for a pin.
    at: wholeSeconds(request.now),
    fact: print,
  };

  if (fact.mode === "derived") {
    if (matched !== undefined) return { ok: true, pin };
    return {
      ok: false,
      reason: "differs",
      detail: "The value is not the source text, so it is not pinned: it has drifted.",
      liveValue: region,
    };
  }

  const check = checkTerms(claimed, region);
  const termCheck: PinTermCheck = { terms: check.terms.length, missing: check.missing };
  if (check.terms.length === 0) {
    return {
      ok: false,
      reason: "no-terms",
      detail:
        "The fact has no checkable term (a number, version, name or code span), so a pin would say nothing about it.",
      termCheck,
    };
  }
  if (check.truncated) {
    return {
      ok: false,
      reason: "terms-truncated",
      detail: "The term check could not examine the whole fact, so it is not pinned.",
      termCheck,
    };
  }
  if (check.missing.length > 0) {
    return {
      ok: false,
      reason: "terms-missing",
      detail: `${check.missing.length} of ${check.terms.length} terms do not occur in the source region: ${check.missing.slice(0, 5).join(", ")}${check.missing.length > 5 ? ", …" : ""}.`,
      termCheck,
    };
  }
  return { ok: true, pin, termCheck };
}

/**
 * Whether an existing pin already says what a new one would, apart from its time: the same
 * region, revision and fact. An up-to-date pin is left untouched, so a second run changes nothing.
 */
export function isPinCurrent(existing: Pin | undefined, next: Pin): boolean {
  return (
    existing !== undefined &&
    existing.sha256 === next.sha256 &&
    existing.rev === next.rev &&
    existing.fact === next.fact
  );
}

/** An ISO 8601 UTC timestamp in whole seconds, the form OKF timestamps and pins use. */
export function wholeSeconds(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

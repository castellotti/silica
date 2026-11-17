// What a scanner is: a pure function from the text of a source to the facts it proposes. A scanner
// reads no files, makes no requests and writes nothing; the generator fetches, checks and writes.

import type { Extract, Locus } from "@castellotti/core";

/** A fact a scanner proposes. Always `derived`: the extractor reproduces what the concept says. */
export interface ProposedFact {
  id: string;
  at: Locus;
  extract: Extract;
}

/** Something a scanner saw and left out, and why. */
export interface Skipped {
  /** What was left out, e.g. a heading. */
  what: string;
  reason: string;
}

export interface ScanResult {
  /** A title the document suggests (its first heading, when it is the only top heading). */
  title?: string;
  facts: ProposedFact[];
  skipped: Skipped[];
}

export interface Scanner<Options> {
  readonly name: string;
  scan(text: string, options: Options): ScanResult;
}

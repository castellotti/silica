// The submit gate's decision (C.8 step 4): given a value, the source it cites, and the source's text
// as Silica fetched it, decide how the value becomes a fact. Pure: the caller fetched the text.
//
//   - `derived` when an extractor reproduces the value exactly (the one given, or one found by
//     trying the whole text, each JSON value, each markdown section and each code block);
//   - `pinned` when every checkable term of the value occurs in the source: pinned on the smallest
//     enclosing section that holds them all;
//   - otherwise rejected, naming the terms the source lacks.

import { type ExtractOptions, extract, parseJsonPointer } from "./extract.ts";
import { codeBlocksIn, findSection, linesText, scanMarkdown } from "./markdown.ts";
import type { Extract, Fact, Pin, SourceRecipe } from "./model.ts";
import { normalise } from "./normalise.ts";
import { buildPin } from "./pin.ts";
import { checkTerms } from "./terms.ts";
import { claimedText, derivedMatch } from "./verify.ts";

/** Largest value a submission may carry. */
export const MAX_SUBMIT_VALUE = 64 * 1024;
/** The type of a note a person taught (a concept made by an attested submission). */
export const NOTE_TYPE = "Note";
/** Most tags a note takes. */
export const MAX_NOTE_TAGS = 8;
const NOTE_TAG = /^[A-Za-z0-9][A-Za-z0-9_/-]{0,39}$/;

/** Why these cannot be a note's tags, or undefined when they can. */
export function noteTagsProblem(tags: readonly unknown[]): string | undefined {
  if (tags.length > MAX_NOTE_TAGS) return `A note takes at most ${MAX_NOTE_TAGS} tags.`;
  const bad = tags.find((t) => typeof t !== "string" || !NOTE_TAG.test(t));
  if (bad === undefined) return undefined;
  return `The tag "${String(bad).slice(0, 40)}" is not one word of letters, digits, '-', '_' or '/'.`;
}

/** Most extractor candidates tried for one source. */
const MAX_CANDIDATES = 2000;

export type PlanResult =
  | { ok: true; mode: "derived" | "pinned"; extract: Extract; pin: Pin }
  | {
      ok: false;
      reason: "extract-failed" | "no-terms" | "not-in-source";
      detail: string;
      missingTerms?: string[];
    };

export interface PlanInput {
  /** The fact as it would be, without its mode, extractor and pin. */
  fact: Omit<Fact, "mode" | "extract" | "pin" | "unpinned">;
  /** An extractor the submitter chose. */
  extract?: Extract;
  text: string;
  rev: string;
  now: Date;
  extractOptions: ExtractOptions;
}

/** Every JSON pointer to a value, depth-first, for a document that parses as JSON. */
function jsonPointers(text: string): string[] {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return [];
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return [];
  }
  const out: string[] = [];
  const walk = (node: unknown, pointer: string): void => {
    if (out.length >= MAX_CANDIDATES || typeof node !== "object" || node === null) return;
    const entries: Array<[string, unknown]> = Array.isArray(node)
      ? node.map((v, i): [string, unknown] => [String(i), v])
      : Object.entries(node as Record<string, unknown>);
    for (const [key, value] of entries) {
      if (out.length >= MAX_CANDIDATES) return;
      const at = `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
      out.push(at);
      walk(value, at);
    }
  };
  walk(root, "");
  return out.filter((p) => parseJsonPointer(p) !== undefined);
}

/** The extractors that can reproduce a whole region of the text, whole text first. */
function exactCandidates(text: string): Extract[] {
  const out: Extract[] = [{ kind: "whole" }];
  for (const pointer of jsonPointers(text)) out.push({ kind: "json-pointer", pointer });
  const blocks = scanMarkdown(text);
  // The innermost sections first, so a code block is named by the heading nearest to it.
  const sized = blocks.headings
    .slice(0, MAX_CANDIDATES)
    .map((h) => ({ h, range: findSection(blocks, h.text, h.level) }))
    .filter(
      (x): x is { h: (typeof blocks.headings)[number]; range: NonNullable<typeof x.range> } =>
        x.range !== undefined,
    )
    .sort((a, b) => a.range.end - a.range.start - (b.range.end - b.range.start));
  const seen = new Set<string>();
  for (const { h } of sized) {
    if (out.length >= MAX_CANDIDATES) break;
    if (seen.has(h.text)) continue; // a repeated heading cannot be named
    seen.add(h.text);
    out.push({ kind: "md-section", heading: h.text, level: h.level });
  }
  const named = new Set<number>(); // each block is named once, by its innermost heading
  for (const { h, range } of sized) {
    codeBlocksIn(blocks, range).forEach((block, index) => {
      if (named.has(block.line)) return;
      named.add(block.line);
      if (out.length < MAX_CANDIDATES) out.push({ kind: "md-codeblock", heading: h.text, index });
    });
  }
  return out;
}

/** The sections of the text, smallest first, as extractors. */
function sectionsSmallestFirst(text: string): Extract[] {
  const blocks = scanMarkdown(text);
  const seen = new Set<string>();
  const found: Array<{ spec: Extract; size: number }> = [];
  for (const h of blocks.headings.slice(0, MAX_CANDIDATES)) {
    if (seen.has(h.text)) continue;
    seen.add(h.text);
    const range = findSection(blocks, h.text, h.level);
    if (!range) continue;
    found.push({
      spec: { kind: "md-section", heading: h.text, level: h.level },
      size: linesText(blocks, range).length,
    });
  }
  return found.sort((a, b) => a.size - b.size).map((f) => f.spec);
}

/** Decides how a submitted value becomes a fact, or why it cannot. */
export function planFact(input: PlanInput): PlanResult {
  const { fact, text, rev, now, extractOptions } = input;
  const claimed = claimedText(fact.value ?? "");
  const build = (mode: "derived" | "pinned", spec: Extract) =>
    buildPin({
      fact: { ...fact, mode, extract: spec } as Fact,
      rev,
      text,
      now,
      extractOptions,
    });

  if (input.extract !== undefined) {
    const got = extract(input.extract, text, extractOptions);
    if (!got.ok) {
      return {
        ok: false,
        reason: "extract-failed",
        detail: `The extractor could not read the source (${got.code}): ${got.message}.`,
      };
    }
    if (derivedMatch(claimed, got.value, normalise(got.value))) {
      const built = build("derived", input.extract);
      if (built.ok) return { ok: true, mode: "derived", extract: input.extract, pin: built.pin };
    }
    const pinned = build("pinned", input.extract);
    if (pinned.ok) return { ok: true, mode: "pinned", extract: input.extract, pin: pinned.pin };
    return failure(claimed, normalise(got.value), pinned);
  }

  // Derived only when exactly one region of the source reproduces the value (the whole text always
  // wins): a short value such as `30` can equal unrelated fields, and the choice would be a guess.
  const matches: Array<{ spec: Extract; pin: Pin }> = [];
  for (const spec of exactCandidates(text)) {
    const got = extract(spec, text, extractOptions);
    if (!got.ok || !derivedMatch(claimed, got.value, normalise(got.value))) continue;
    const built = build("derived", spec);
    if (!built.ok) continue;
    if (spec.kind === "whole") return { ok: true, mode: "derived", extract: spec, pin: built.pin };
    matches.push({ spec, pin: built.pin });
  }
  const only = matches.length === 1 ? matches[0] : undefined;
  if (only) return { ok: true, mode: "derived", extract: only.spec, pin: only.pin };
  for (const spec of [...sectionsSmallestFirst(text), { kind: "whole" } as Extract]) {
    const built = build("pinned", spec);
    if (built.ok) return { ok: true, mode: "pinned", extract: spec, pin: built.pin };
  }
  return failure(claimed, normalise(text), build("pinned", { kind: "whole" }));
}

function failure(claimed: string, region: string, built: ReturnType<typeof buildPin>): PlanResult {
  if (built.ok) throw new Error("not a failure");
  if (built.reason === "no-terms") {
    return {
      ok: false,
      reason: "no-terms",
      detail:
        "The value has nothing checkable in it (no number, version, name or code span), and it is not an exact piece of the source, so it cannot be checked.",
    };
  }
  const check = checkTerms(claimed, region);
  const missing = check.missing.length > 0 ? check.missing : (built.termCheck?.missing ?? []);
  return {
    ok: false,
    reason: "not-in-source",
    detail:
      missing.length > 0
        ? `The source does not contain: ${missing.slice(0, 8).join(", ")}${missing.length > 8 ? ", …" : ""}.`
        : "The value could not be matched to the source.",
    missingTerms: missing,
  };
}

/** A person-readable name of a source, for `sources[]` and the pull request. */
export function sourceResource(recipe: SourceRecipe): string {
  switch (recipe.kind) {
    case "http":
      return recipe.url;
    case "file":
      return recipe.path;
    case "git":
      return `${recipe.repo}${recipe.ref ? `@${recipe.ref}` : ""}:${recipe.path}`;
    case "attested":
      return "attestation";
  }
}

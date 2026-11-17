// Resolving a fact's locus inside a concept to one of the three locus states.

import {
  canonicalValue,
  codeBlocksIn,
  findSection,
  type Locus,
  type LocusState,
  linesText,
  type MdBlocks,
  normalise,
  PLACEHOLDER,
  stripFootnotes,
} from "@castellotti/core";

export interface ResolvedLocus {
  state: LocusState;
  /** The locus value as written. Present unless the locus is absent. */
  value?: string;
}

/**
 * Finds a locus in a concept.
 *
 * - `section`: the body under the first heading whose trimmed text equals the name exactly, up
 *   to the next heading of the same or a higher level.
 * - `codeblock`: the content of the n-th fenced code block under that heading.
 * - `field`: the top-level frontmatter key, matched exactly (never by prefix). A string is
 *   itself, null is empty, and anything else is its canonical JSON text.
 * - `body`: everything after the frontmatter.
 *
 * A locus that exists holds a placeholder when its value, without footnotes and normalised, is
 * exactly {@link PLACEHOLDER}.
 */
export function resolveLocus(
  at: Locus,
  blocks: MdBlocks,
  frontmatter: Record<string, unknown> | undefined,
): ResolvedLocus {
  const value = locusValue(at, blocks, frontmatter);
  if (value === undefined) return { state: "absent" };
  // The full comparison scans the markdown; most values cannot hold the placeholder at all.
  const placeholder =
    value.includes(PLACEHOLDER) && normalise(stripFootnotes(value)) === PLACEHOLDER;
  const state = placeholder ? "placeholder" : "present";
  return { state, value };
}

function locusValue(
  at: Locus,
  blocks: MdBlocks,
  frontmatter: Record<string, unknown> | undefined,
): string | undefined {
  if ("body" in at) return linesText(blocks, { start: blocks.start, end: blocks.lines.length });
  if ("field" in at) {
    if (frontmatter === undefined || !Object.hasOwn(frontmatter, at.field)) return undefined;
    const v = frontmatter[at.field];
    return v === null ? "" : canonicalValue(v);
  }
  if ("section" in at) {
    const range = findSection(blocks, at.section);
    return range === undefined ? undefined : linesText(blocks, range);
  }
  const range = findSection(blocks, at.codeblock.section);
  if (range === undefined) return undefined;
  return codeBlocksIn(blocks, range)[at.codeblock.index]?.content;
}

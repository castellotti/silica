// The markdown scanner: one `derived` fact per top-level section of a document, and one per fenced
// code block under a section about installing, running, testing or building.
//
// The top level is the shallowest heading level, not counting a lone first `#` heading (the
// document's title). A section's text runs to the next heading of its level, so its sub-sections
// are part of it. Anything the extractors could not find again is left out and reported.

import {
  codeBlocksIn,
  DEFAULT_CODEBLOCK_WORDS,
  findSection,
  linesText,
  type MdBlocks,
  type MdHeading,
  scanMarkdown,
  stripFootnotes,
} from "@castellotti/core";
import { IdPool, slugOf } from "./slug.ts";
import type { ProposedFact, Scanner, ScanResult, Skipped } from "./types.ts";

export interface MarkdownOptions {
  /** Words that start a word in a heading whose code blocks become facts. */
  codeblocks: readonly string[];
}

export const DEFAULT_MARKDOWN_OPTIONS: MarkdownOptions = {
  codeblocks: DEFAULT_CODEBLOCK_WORDS,
};

/**
 * A section of the generated concept is a `##` heading under the title. Headings inside a
 * section at that depth or shallower would end it, so a section holding one is left out.
 */
const CONCEPT_SECTION_LEVEL = 2;

function wordsPattern(words: readonly string[]): RegExp | undefined {
  const parts = words
    .map((w) => w.trim())
    .filter((w) => w !== "")
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return parts.length === 0
    ? undefined
    : new RegExp(`(?:^|[^\\p{L}\\p{N}])(?:${parts.join("|")})`, "iu");
}

function describe(h: MdHeading): string {
  return `${"#".repeat(h.level)} ${h.text}`;
}

function scan(text: string, options: MarkdownOptions): ScanResult {
  const blocks = scanMarkdown(text);
  const headings = blocks.headings;
  const skipped: Skipped[] = [];
  const facts: ProposedFact[] = [];
  if (headings.length === 0) {
    return { facts, skipped: [{ what: "the document", reason: "it has no headings" }] };
  }
  const first = headings[0] as MdHeading;
  const lone = first.level === 1 && headings.filter((h) => h.level === 1).length === 1;
  const pool = lone ? headings.slice(1) : headings;
  const title = lone ? first.text : undefined;
  if (pool.length === 0) {
    return {
      ...(title !== undefined ? { title } : {}),
      facts,
      skipped: [{ what: "the document", reason: "it has a title and no sections" }],
    };
  }
  const level = Math.min(...pool.map((h) => h.level));
  const keywords = wordsPattern(options.codeblocks);
  const ids = new IdPool();
  const seen = new Set<string>();

  for (const h of pool) {
    if (h.level !== level) continue;
    if (seen.has(h.text)) {
      skipped.push({
        what: describe(h),
        reason: "another section has the same heading, and an extractor finds the first",
      });
      continue;
    }
    seen.add(h.text);
    const section = findSection(blocks, h.text, level);
    if (section === undefined) {
      skipped.push({ what: describe(h), reason: "the heading cannot be found again" });
      continue;
    }
    const body = linesText(blocks, section);
    if (body.trim() === "") {
      skipped.push({ what: describe(h), reason: "the section is empty" });
      continue;
    }
    if (stripFootnotes(body) !== body) {
      skipped.push({
        what: describe(h),
        reason: "the section has footnotes, which a store reads as provenance",
      });
      continue;
    }
    const slug = slugOf(h.text);
    const shallowest = shallowestInside(blocks, section.start, section.end);
    if (shallowest !== undefined && shallowest <= CONCEPT_SECTION_LEVEL) {
      skipped.push({
        what: describe(h),
        reason: `it holds a level ${shallowest} heading, which would end the section in a concept`,
      });
    } else {
      facts.push({
        id: ids.take(slug),
        at: { section: h.text },
        extract: { kind: "md-section", heading: h.text, level },
      });
    }
    if (keywords?.test(h.text) && pool.some((o) => o !== h && o.text === h.text)) {
      skipped.push({
        what: `code blocks under ${describe(h)}`,
        reason: "another heading has the same text, and the code block extractor finds the first",
      });
    } else if (keywords?.test(h.text)) {
      codeBlockFacts(blocks, h, section, slug, ids, facts, skipped);
    }
  }
  return { ...(title !== undefined ? { title } : {}), facts, skipped };
}

/** The shallowest heading level among the headings in the lines `[start, end)`, if any. */
function shallowestInside(blocks: MdBlocks, start: number, end: number): number | undefined {
  let level: number | undefined;
  for (const h of blocks.headings) {
    if (h.line >= start && h.line < end && (level === undefined || h.level < level))
      level = h.level;
  }
  return level;
}

function codeBlockFacts(
  blocks: MdBlocks,
  heading: MdHeading,
  section: { start: number; end: number },
  slug: string,
  ids: IdPool,
  facts: ProposedFact[],
  skipped: Skipped[],
): void {
  codeBlocksIn(blocks, section).forEach((block, index) => {
    if (block.content.trim() === "") {
      skipped.push({
        what: `code block ${index} under ${describe(heading)}`,
        reason: "it is empty",
      });
      return;
    }
    facts.push({
      id: ids.take(`${slug}-code-${index}`),
      at: { codeblock: { section: heading.text, index } },
      extract: { kind: "md-codeblock", heading: heading.text, index },
    });
  });
}

export const markdownScanner: Scanner<MarkdownOptions> = { name: "markdown", scan };

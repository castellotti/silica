// Surgical edits of a concept's markdown body: replace the content of one locus, or add the locus
// when it does not exist. Only the locus content is replaced; its heading, the blank lines around
// it, every other section and the bytes of the frontmatter stay as they are. Provenance is a
// footnote: `[^id]` after the value and a `[^id]: title` definition at the end of the file.

import {
  claimedText,
  codeBlocksIn,
  findSection,
  type Locus,
  type MdBlocks,
  type SourceRef,
  scanMarkdown,
} from "@castellotti/core";
import { lineStarts, newlineOf, type Splice } from "./edit.ts";

const BLANK = /^[ \t]*$/;
const REF = /\[\^([^\]\s]{1,256})\](?!:)/g;
const CLOSING_FENCE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

export interface BodyWrite {
  at: Locus;
  /** The new value, without footnotes. */
  value: string;
  /** Cited source: gets a footnote reference and definition when the locus can carry one. */
  source?: SourceRef | undefined;
  /** Write the reference to `source` even when the locus already holds the value. */
  cite?: boolean;
  /** A source id the locus stops citing; its definition goes once nothing refers to it. */
  uncite?: string | undefined;
}

/** Position of lines in the text: offsets of line starts and the line content. */
class Doc {
  readonly text: string;
  readonly nl: string;
  readonly blocks: MdBlocks;
  readonly starts: number[];

  constructor(text: string) {
    this.text = text;
    this.nl = newlineOf(text);
    this.blocks = scanMarkdown(text);
    this.starts = lineStarts(text);
  }

  get lines(): string[] {
    return this.blocks.lines;
  }

  /** Offset of the end of line `i` (before its line ending). */
  endOf(i: number): number {
    return (this.starts[i] as number) + (this.lines[i] as string).length;
  }

  isDefLine(i: number): boolean {
    return this.blocks.footnoteDefs.some((d) => i >= d.line && i < d.end);
  }

  /** First and one-past-last line of the content in `[s, e)`: no blank border, no footnote defs at the end. */
  contentOf(s: number, e: number): { first: number; last: number } | undefined {
    let first = s;
    while (first < e && BLANK.test(this.lines[first] as string)) first++;
    let last = e;
    while (
      last > first &&
      (BLANK.test(this.lines[last - 1] as string) || this.isDefLine(last - 1))
    ) {
      last--;
    }
    return first < last ? { first, last } : undefined;
  }
}

/**
 * Heading level for a new section: that of the document's top-level sections (the shallowest
 * heading level, not counting a lone first `#` title), so a new section is never nested in the
 * sub-section that happens to come last. Two (below a title) when there are no sections yet.
 */
function newSectionLevel(blocks: MdBlocks): number {
  const headings = blocks.headings;
  const lone = headings[0]?.level === 1 && headings.filter((h) => h.level === 1).length === 1;
  const sections = lone ? headings.slice(1) : headings;
  return sections.length === 0 ? 2 : Math.min(...sections.map((h) => h.level));
}

function refLabels(text: string): string[] {
  const labels: string[] = [];
  for (const m of text.matchAll(REF)) {
    const label = m[1] as string;
    if (!labels.includes(label)) labels.push(label);
  }
  return labels;
}

/** The value with `[^label]` references after its last line (or after a blank line below code). */
function withRefs(core: string, labels: readonly string[]): string {
  const missing = labels.filter((l) => !refLabels(core).includes(l));
  if (missing.length === 0) return core;
  const refs = missing.map((l) => `[^${l}]`).join("");
  const blocks = scanMarkdown(core);
  const lastLine = blocks.lines.length - 1;
  const inCode =
    blocks.codeBlocks.some((b) => lastLine >= b.line && lastLine < b.end) ||
    blocks.indentedCode.some((r) => lastLine >= r.start && lastLine < r.end);
  return core === "" || inCode ? `${core}\n\n${refs}` : `${core}${refs}`;
}

/** A value as text to insert: blank border lines dropped, line endings those of the file. */
function coreOf(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .replace(/(?:\n[ \t]*)+$/, "");
}

function definition(source: SourceRef): string {
  const title = (source.title ?? source.resource).replace(/\s+/g, " ").trim();
  return `[^${source.id}]: ${title}`;
}

/** The splice that adds `[^id]: title` at the end of the file, unless the file defines `id`. */
function defSplice(doc: Doc, source: SourceRef, at: number): Splice | undefined {
  if (doc.blocks.footnoteDefs.some((d) => d.label === source.id)) return undefined;
  const text = doc.text;
  const nl = doc.nl;
  const endsInDef = doc.blocks.footnoteDefs.some((d) => d.end >= doc.lines.length - 1);
  const lead = text.endsWith("\n") || text.endsWith("\r") ? "" : nl;
  const gap = endsInDef ? "" : nl;
  return { start: at, end: at, text: `${lead}${gap}${definition(source)}${nl}` };
}

/** Whether a locus kind can carry a footnote reference. */
function carriesRef(at: Locus): boolean {
  return "section" in at || "body" in at;
}

/**
 * Computes the splices that write `write` into the body of `text`. Returns none when the locus
 * already holds the value (compared without footnotes and after normalisation).
 */
export function bodyEdits(text: string, write: BodyWrite): Splice[] {
  const doc = new Doc(text);
  const { at } = write;
  if ("field" in at) throw new Error("internal error: a field locus is not in the body");
  const ref = carriesRef(at) ? write.source : undefined;
  const splices =
    "codeblock" in at
      ? codeblockEdits(doc, at.codeblock, write.value)
      : textEdits(doc, at, write, ref);
  if (splices.length === 0) return splices;
  // A reference needs its definition; a codeblock or field locus carries neither.
  if (ref !== undefined) {
    const def = defSplice(doc, ref, text.length);
    if (def !== undefined) splices.push(def);
  }
  if (write.uncite !== undefined && splices[0] !== undefined) {
    const gone = undefSplice(doc, write.uncite, splices[0]);
    if (gone !== undefined) splices.push(gone);
  }
  return splices;
}

/**
 * The splice that removes the definition of `label`, once the file refers to it nowhere but in
 * `replaced` (the locus being written). A definition inside the locus is left alone.
 */
function undefSplice(doc: Doc, label: string, replaced: Splice): Splice | undefined {
  const rest = doc.text.slice(0, replaced.start) + doc.text.slice(replaced.end);
  if (refLabels(rest).includes(label)) return undefined;
  const def = doc.blocks.footnoteDefs.find((d) => d.label === label);
  if (def === undefined) return undefined;
  const start = doc.starts[def.line] as number;
  const end = doc.starts[def.end] ?? doc.text.length;
  if (start < replaced.end && end > replaced.start) return undefined;
  return { start, end, text: "" };
}

function textEdits(doc: Doc, at: Locus, write: BodyWrite, ref: SourceRef | undefined): Splice[] {
  let s: number;
  let e: number;
  let heading: string | undefined;
  if ("body" in at) {
    s = doc.blocks.start;
    e = doc.lines.length;
  } else {
    heading = (at as { section: string }).section;
    const range = findSection(doc.blocks, heading);
    if (range === undefined) return [addSection(doc, heading, write, ref)];
    s = range.start;
    e = range.end;
  }
  const content = doc.contentOf(s, e);
  const old = content === undefined ? "" : doc.lines.slice(content.first, content.last).join("\n");
  const oldLabels = refLabels(old);
  const cited =
    (ref === undefined || !write.cite || oldLabels.includes(ref.id)) &&
    (write.uncite === undefined || !oldLabels.includes(write.uncite));
  if (content !== undefined && claimedText(old) === claimedText(write.value) && cited) return [];
  if (content === undefined && claimedText(write.value) === "") return [];

  const labels = oldLabels.filter((l) => l !== write.uncite);
  if (ref !== undefined && !labels.includes(ref.id)) labels.push(ref.id);
  // The value read from the file may carry the reference being dropped.
  const value =
    write.uncite === undefined ? write.value : write.value.replaceAll(`[^${write.uncite}]`, "");
  const core = withRefs(coreOf(value), labels).split("\n").join(doc.nl);
  if (content === undefined) {
    // An empty section: a blank line, the text, and a blank line before the next heading.
    const start = doc.starts[s] ?? doc.text.length;
    const before = start === doc.text.length && !/\n$|\r$/.test(doc.text) ? doc.nl : "";
    // A blank line already inside the (empty) section keeps the heading apart from the next one.
    const after = e < doc.lines.length && s === e ? doc.nl : "";
    return [{ start, end: start, text: `${before}${doc.nl}${core}${doc.nl}${after}` }];
  }
  // Footnote definitions in the middle of the old content would be lost with it: keep them.
  const kept = doc.blocks.footnoteDefs
    .filter((d) => d.line >= content.first && d.end <= content.last)
    .map((d) => doc.lines.slice(d.line, d.end).join(doc.nl));
  const tail = kept.length > 0 ? `${doc.nl}${doc.nl}${kept.join(doc.nl)}` : "";
  return [
    {
      start: doc.starts[content.first] as number,
      end: doc.endOf(content.last - 1),
      text: core + tail,
    },
  ];
}

/** A new section after the last content of the file (before any trailing footnote definitions). */
function addSection(
  doc: Doc,
  heading: string,
  write: BodyWrite,
  ref: SourceRef | undefined,
): Splice {
  const labels = ref === undefined ? [] : [ref.id];
  const core = withRefs(coreOf(write.value), labels).split("\n").join(doc.nl);
  const level = "#".repeat(newSectionLevel(doc.blocks));
  return endOfContent(doc, `${level} ${heading}${doc.nl}${doc.nl}${core}`);
}

/** Inserts `block` after the last content line of the file, separated by a blank line. */
function endOfContent(doc: Doc, block: string): Splice {
  const content = doc.contentOf(doc.blocks.start, doc.lines.length);
  if (content === undefined) {
    // No body yet: a blank line after the frontmatter, then the block.
    const at = doc.starts[doc.blocks.start] ?? doc.text.length;
    const lead = /[\r\n]$/.test(doc.text) ? doc.nl : doc.nl + doc.nl;
    return { start: at, end: at, text: `${lead}${block}${doc.nl}` };
  }
  const at = doc.endOf(content.last - 1);
  return { start: at, end: at, text: `${doc.nl}${doc.nl}${block}` };
}

function fenceFor(content: string): string {
  let longest = 2;
  for (const m of content.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return "`".repeat(longest + 1);
}

function codeblockEdits(doc: Doc, at: { section: string; index: number }, value: string): Splice[] {
  const range = findSection(doc.blocks, at.section);
  // One final line break belongs to the value's last line, not to the block.
  const content = value.replace(/\r\n?/g, "\n").replace(/\n$/, "");
  if (range === undefined) {
    const fence = fenceFor(content);
    const heading = `${"#".repeat(newSectionLevel(doc.blocks))} ${at.section}`;
    const body = `${fence}${doc.nl}${content.split("\n").join(doc.nl)}${doc.nl}${fence}`;
    return [endOfContent(doc, `${heading}${doc.nl}${doc.nl}${body}`)];
  }
  const blocks = codeBlocksIn(doc.blocks, range);
  const block = blocks[at.index];
  if (block === undefined) {
    if (at.index !== blocks.length) {
      throw new Error(
        `section '${at.section}' has ${blocks.length} code blocks; cannot add index ${at.index}`,
      );
    }
    const fence = fenceFor(content);
    const body = `${fence}${doc.nl}${content.split("\n").join(doc.nl)}${doc.nl}${fence}`;
    const last = doc.contentOf(range.start, range.end);
    const pos = last === undefined ? (doc.starts[range.start] as number) : doc.endOf(last.last - 1);
    const text = last === undefined ? `${doc.nl}${body}${doc.nl}` : `${doc.nl}${doc.nl}${body}`;
    return [{ start: pos, end: pos, text }];
  }
  if (claimedText(block.content) === claimedText(content)) return [];
  const closing = block.end - 1;
  const open = doc.lines[block.line] as string;
  const closed = closing > block.line && CLOSING_FENCE.test(doc.lines[closing] as string);
  if (!closed) throw new Error(`the code block in section '${at.section}' is not closed`);
  const fence = (/^[ \t]*(`{3,}|~{3,})/.exec(open) as RegExpExecArray)[1] as string;
  for (const line of content.split("\n")) {
    const m = CLOSING_FENCE.exec(line);
    if (m && (m[1] as string)[0] === fence[0] && (m[1] as string).length >= fence.length) {
      throw new Error("the new code would end the code block it is written into");
    }
  }
  const indent = /^[ \t]*/.exec(open)?.[0] ?? "";
  const body =
    content === ""
      ? ""
      : content
          .split("\n")
          .map((l) => (l === "" ? l : indent + l) + doc.nl)
          .join("");
  return [
    { start: doc.starts[block.line + 1] as number, end: doc.starts[closing] as number, text: body },
  ];
}

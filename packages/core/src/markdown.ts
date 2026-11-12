// A small markdown block scanner: headings, fenced code blocks and footnotes. It finds blocks
// only; inline markup is left as written. Shared by the extractors and the OKF store adapter.

export interface MdHeading {
  level: number;
  /** Heading text, trimmed, with an ATX closing sequence removed. Inline markup is kept. */
  text: string;
  /** First line of the heading (for a setext heading, its first text line). */
  line: number;
  /** First line after the heading. */
  bodyStart: number;
}

export interface MdCodeBlock {
  /** Line of the opening fence. */
  line: number;
  /** Line after the closing fence (or the line count if the fence is never closed). */
  end: number;
  /** Info string after the opening fence, trimmed (e.g. `bash`). */
  info: string;
  /** The lines between the fences, with the fence's indentation removed, joined by `\n`. */
  content: string;
}

export interface MdFootnoteDef {
  label: string;
  line: number;
  /** Line after the definition and its indented continuation lines. */
  end: number;
}

export interface MdBlocks {
  /** The input split into lines (CRLF, CR and LF all end a line). */
  lines: string[];
  /** First line after a leading YAML frontmatter block, or 0. */
  start: number;
  headings: MdHeading[];
  codeBlocks: MdCodeBlock[];
  footnoteDefs: MdFootnoteDef[];
}

/** A range of lines, `start` inclusive and `end` exclusive. */
export interface LineRange {
  start: number;
  end: number;
}

const OPEN_FENCE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const ATX_CLOSING = /(?:^|[ \t]+)#+[ \t]*$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const LIST_ITEM = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
const BLOCK_QUOTE = /^ {0,3}>/;
const FOOTNOTE_DEF = /^ {0,3}\[\^([^\]\s]+)\]:/;
const BLANK = /^[ \t]*$/;

export function splitLines(text: string): string[] {
  return text.split(/\r\n?|\n/);
}

function indentWidth(line: string): number {
  let width = 0;
  for (const ch of line) {
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 4 - (width % 4);
    else break;
  }
  return width;
}

/** Removes up to `width` columns of leading spaces or tabs. */
function dedent(line: string, width: number): string {
  let col = 0;
  let i = 0;
  while (i < line.length && col < width) {
    const ch = line[i];
    if (ch === " ") col += 1;
    else if (ch === "\t") col += 4 - (col % 4);
    else break;
    i++;
  }
  return line.slice(i);
}

/** The line after the closing fence for a fence opened at `open`, or `lines.length`. */
function closingFence(lines: string[], open: number, marker: string): number {
  const close = new RegExp(`^[ \\t]*${marker[0] === "`" ? "`" : "~"}{${marker.length},}[ \\t]*$`);
  for (let j = open + 1; j < lines.length; j++) {
    if (close.test(lines[j] as string)) return j;
  }
  return lines.length;
}

function frontmatterEnd(lines: string[]): number {
  if (lines[0]?.trimEnd() !== "---") return 0;
  for (let j = 1; j < lines.length; j++) {
    const line = (lines[j] as string).trimEnd();
    if (line === "---" || line === "...") return j + 1;
  }
  return 0;
}

/**
 * Scans markdown into blocks. Follows CommonMark for ATX and setext headings, fenced code and
 * thematic breaks, with two deliberate simplifications: fences are recognised at any indentation
 * (so code inside list items is found), and headings inside block quotes or list items are not
 * section headings. A leading YAML frontmatter block is skipped. Linear in the input size.
 */
export function scanMarkdown(text: string): MdBlocks {
  const lines = splitLines(text);
  const start = frontmatterEnd(lines);
  const headings: MdHeading[] = [];
  const codeBlocks: MdCodeBlock[] = [];
  const footnoteDefs: MdFootnoteDef[] = [];
  let paragraph = -1; // first line of the open paragraph, or -1

  let i = start;
  while (i < lines.length) {
    const line = lines[i] as string;

    const fence = OPEN_FENCE.exec(line);
    // A backtick fence's info string may not contain a backtick (that is an inline code span).
    if (fence && !(fence[2]?.startsWith("`") && fence[3]?.includes("`"))) {
      const indent = indentWidth(line);
      const marker = fence[2] as string;
      const close = closingFence(lines, i, marker);
      const content = lines.slice(i + 1, close).map((l) => dedent(l, indent));
      const end = Math.min(close + 1, lines.length);
      codeBlocks.push({ line: i, end, info: (fence[3] ?? "").trim(), content: content.join("\n") });
      paragraph = -1;
      i = end;
      continue;
    }

    if (BLANK.test(line)) {
      paragraph = -1;
      i++;
      continue;
    }

    if (indentWidth(line) <= 3) {
      const atx = ATX.exec(line);
      if (atx) {
        const raw = (atx[2] ?? "").replace(ATX_CLOSING, "");
        headings.push({ level: atx[1]?.length ?? 1, text: raw.trim(), line: i, bodyStart: i + 1 });
        paragraph = -1;
        i++;
        continue;
      }
      const setext = SETEXT.exec(line);
      if (setext && paragraph !== -1) {
        const text = lines
          .slice(paragraph, i)
          .map((l) => l.trim())
          .join(" ");
        const level = setext[1]?.startsWith("=") ? 1 : 2;
        headings.push({ level, text, line: paragraph, bodyStart: i + 1 });
        paragraph = -1;
        i++;
        continue;
      }
      const def = FOOTNOTE_DEF.exec(line);
      if (def) {
        let end = i + 1;
        // Continuation lines are indented; blank lines inside are kept if indented text follows.
        for (let j = i + 1; j < lines.length; j++) {
          const next = lines[j] as string;
          if (BLANK.test(next)) continue;
          if (indentWidth(next) < 4) break;
          end = j + 1;
        }
        footnoteDefs.push({ label: def[1] as string, line: i, end });
        paragraph = -1;
        i = end;
        continue;
      }
      if (THEMATIC_BREAK.test(line) || LIST_ITEM.test(line) || BLOCK_QUOTE.test(line)) {
        paragraph = -1;
        i++;
        continue;
      }
    } else if (paragraph === -1) {
      i++; // indented code
      continue;
    }

    if (paragraph === -1) paragraph = i;
    i++;
  }

  return { lines, start, headings, codeBlocks, footnoteDefs };
}

/**
 * The body of the first heading whose trimmed text equals `heading` (and whose level equals
 * `level`, if given): the lines after it, up to the next heading of the same or a higher level.
 */
export function findSection(
  blocks: MdBlocks,
  heading: string,
  level?: number,
): (LineRange & { heading: MdHeading }) | undefined {
  const wanted = heading.trim();
  const index = blocks.headings.findIndex(
    (h) => h.text === wanted && (level === undefined || h.level === level),
  );
  if (index === -1) return undefined;
  const found = blocks.headings[index] as MdHeading;
  const next = blocks.headings.slice(index + 1).find((h) => h.level <= found.level);
  return { start: found.bodyStart, end: next?.line ?? blocks.lines.length, heading: found };
}

export function linesText(blocks: MdBlocks, range: LineRange): string {
  return blocks.lines.slice(range.start, range.end).join("\n");
}

/** Fenced code blocks that open inside the range, in order. */
export function codeBlocksIn(blocks: MdBlocks, range: LineRange): MdCodeBlock[] {
  return blocks.codeBlocks.filter((b) => b.line >= range.start && b.line < range.end);
}

const FOOTNOTE_REF = /^[ \t]*\[\^[^\]\s]+\](?!:)/;

/** Removes footnote references (with any spaces before them) outside inline code spans. */
function stripRefs(line: string): string {
  let out = "";
  let i = 0;
  const unclosed = new Set<number>(); // backtick run lengths with no closing run further on
  while (i < line.length) {
    const ch = line[i];
    if (ch === "`") {
      let j = i;
      while (line[j] === "`") j++;
      const run = j - i;
      let close = -1;
      if (!unclosed.has(run)) {
        for (let k = line.indexOf("`", j); k !== -1; k = line.indexOf("`", k)) {
          let e = k;
          while (line[e] === "`") e++;
          if (e - k === run) {
            close = e;
            break;
          }
          k = e;
        }
        if (close === -1) unclosed.add(run);
      }
      const to = close === -1 ? j : close;
      out += line.slice(i, to);
      i = to;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "[") {
      const ref = FOOTNOTE_REF.exec(line.slice(i, i + 256));
      if (ref) {
        i += ref[0].length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Removes footnote definitions (with their continuation lines) and footnote references
 * (`[^id]`, with any spaces before them) outside code. Text inside fenced code blocks and inline
 * code spans is kept.
 */
export function stripFootnotes(text: string): string {
  const blocks = scanMarkdown(text);
  const drop = new Set<number>();
  for (const def of blocks.footnoteDefs) {
    for (let j = def.line; j < def.end; j++) drop.add(j);
  }
  const inCode = new Set<number>();
  for (const block of blocks.codeBlocks) {
    for (let j = block.line; j < block.end; j++) inCode.add(j);
  }
  const out: string[] = [];
  blocks.lines.forEach((line, j) => {
    if (drop.has(j)) return;
    if (inCode.has(j) || j < blocks.start || !line.includes("[^")) {
      out.push(line);
      return;
    }
    out.push(stripRefs(line));
  });
  return out.join("\n");
}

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
  /** The input split into lines (CRLF, CR and LF all end a line), without a leading BOM. */
  lines: string[];
  /** First line after a leading YAML frontmatter block, or 0. */
  start: number;
  headings: MdHeading[];
  codeBlocks: MdCodeBlock[];
  footnoteDefs: MdFootnoteDef[];
  /** Indented code blocks outside list items; blank lines between code lines are left out. */
  indentedCode: LineRange[];
}

/** A range of lines, `start` inclusive and `end` exclusive. */
export interface LineRange {
  start: number;
  end: number;
}

// The `s` flag lets `.` match U+2028 and U+2029, which do not end a line here; without it a line
// containing one would make these anchored patterns backtrack quadratically.
const OPEN_FENCE = /^[ \t]*(`{3,}|~{3,})(.*)$/s;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/s;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const LIST_ITEM = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)/;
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

/**
 * Where a fence opened at `open` ends. `close` is the line of the closing fence; `closed` is false
 * when there is none, and then `close` is the first line after the content: `lines.length`, or,
 * inside a list item (`itemIndent` > 0), the first non-blank line indented less than the item's
 * content, which ends the item and the fence with it (CommonMark).
 */
function closingFence(
  lines: string[],
  open: number,
  marker: string,
  itemIndent: number,
): { close: number; closed: boolean } {
  const close = new RegExp(`^[ \\t]*${marker[0] === "`" ? "`" : "~"}{${marker.length},}[ \\t]*$`);
  let lastText = open;
  for (let j = open + 1; j < lines.length; j++) {
    const line = lines[j] as string;
    if (BLANK.test(line)) continue;
    if (itemIndent > 0 && indentWidth(line) < itemIndent)
      return { close: lastText + 1, closed: false };
    if (close.test(line)) return { close: j, closed: true };
    lastText = j;
  }
  return { close: lines.length, closed: false };
}

/** Heading text without an ATX closing sequence (`## Title ##`). Linear: no regex backtracking. */
function stripAtxClosing(text: string): string {
  const trimmed = text.trimEnd();
  let j = trimmed.length;
  while (j > 0 && trimmed[j - 1] === "#") j--;
  if (j === 0) return "";
  const before = trimmed[j - 1];
  return j < trimmed.length && (before === " " || before === "\t") ? trimmed.slice(0, j) : trimmed;
}

/** Column where a list item's content starts (CommonMark: the marker plus 1–4 spaces). */
function listContentIndent(line: string, marker: string): number {
  const rest = line.slice(marker.length);
  if (BLANK.test(rest)) return marker.length + 1;
  const spaces = indentWidth(rest);
  return marker.length + (spaces > 4 ? 1 : spaces);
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
 * Scans markdown into blocks. Follows CommonMark for ATX and setext headings, fenced and indented
 * code and thematic breaks, with simplifications: list items and block quotes are not parsed into
 * blocks of their own, so nothing inside them is a section heading (including a setext underline
 * after a lazy continuation line), but fences inside list items are found. A leading byte order
 * mark and YAML frontmatter block are skipped. Linear in the input size.
 */
export function scanMarkdown(text: string): MdBlocks {
  const lines = splitLines(text.startsWith("\uFEFF") ? text.slice(1) : text);
  const start = frontmatterEnd(lines);
  const headings: MdHeading[] = [];
  const codeBlocks: MdCodeBlock[] = [];
  const footnoteDefs: MdFootnoteDef[] = [];
  const indentedCode: LineRange[] = [];
  let paragraph = -1; // first line of the open top-level paragraph, or -1
  let lazy = false; // the previous line was in a list item or block quote: text continues it
  let listIndent = -1; // content column of the open list item, or -1
  const closeBlocks = () => {
    paragraph = -1;
    lazy = false;
    listIndent = -1;
  };

  let i = start;
  while (i < lines.length) {
    const line = lines[i] as string;

    if (BLANK.test(line)) {
      paragraph = -1;
      lazy = false; // a list stays open across blank lines; its indented content follows
      i++;
      continue;
    }

    const indent = indentWidth(line);
    const inList = listIndent !== -1 && indent >= listIndent;
    const relative = inList ? indent - listIndent : indent;

    const fence = relative <= 3 ? OPEN_FENCE.exec(line) : null;
    // A backtick fence's info string may not contain a backtick (that is an inline code span).
    if (fence && !(fence[1]?.startsWith("`") && fence[2]?.includes("`"))) {
      const { close, closed } = closingFence(lines, i, fence[1] as string, inList ? listIndent : 0);
      const content = lines.slice(i + 1, close).map((l) => dedent(l, indent));
      const end = closed ? close + 1 : close;
      codeBlocks.push({ line: i, end, info: (fence[2] ?? "").trim(), content: content.join("\n") });
      const keepList = inList ? listIndent : -1;
      closeBlocks();
      listIndent = keepList;
      i = end;
      continue;
    }

    if (inList) {
      lazy = true; // list item content, not a top-level block
      i++;
      continue;
    }

    if (indent >= 4) {
      if (paragraph === -1 && !lazy) {
        const last = indentedCode.at(-1);
        if (last && last.end === i) last.end = i + 1;
        else indentedCode.push({ start: i, end: i + 1 });
      }
      i++; // indented code, or a continuation line
      continue;
    }

    const atx = ATX.exec(line);
    if (atx) {
      const level = atx[1]?.length ?? 1;
      const title = stripAtxClosing(atx[2] ?? "").trim();
      headings.push({ level, text: title, line: i, bodyStart: i + 1 });
      closeBlocks();
      i++;
      continue;
    }
    const setext = SETEXT.exec(line);
    if (setext && paragraph !== -1) {
      const title = lines
        .slice(paragraph, i)
        .map((l) => l.trim())
        .join(" ");
      const level = setext[1]?.startsWith("=") ? 1 : 2;
      headings.push({ level, text: title, line: paragraph, bodyStart: i + 1 });
      closeBlocks();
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
      closeBlocks();
      i = end;
      continue;
    }
    if (THEMATIC_BREAK.test(line)) {
      closeBlocks();
      i++;
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) {
      closeBlocks();
      lazy = true;
      listIndent = listContentIndent(line, item[0]);
      i++;
      continue;
    }
    if (BLOCK_QUOTE.test(line)) {
      closeBlocks();
      lazy = true;
      i++;
      continue;
    }

    // Paragraph text; right after a list item or block quote line it continues that block.
    if (!lazy) {
      listIndent = -1;
      if (paragraph === -1) paragraph = i;
    }
    i++;
  }

  return { lines, start, headings, codeBlocks, footnoteDefs, indentedCode };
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
  const next = blocks.headings.find((h, k) => k > index && h.level <= found.level);
  return { start: found.bodyStart, end: next?.line ?? blocks.lines.length, heading: found };
}

export function linesText(blocks: MdBlocks, range: LineRange): string {
  return blocks.lines.slice(range.start, range.end).join("\n");
}

/** Fenced code blocks that open inside the range, in order. */
export function codeBlocksIn(blocks: MdBlocks, range: LineRange): MdCodeBlock[] {
  return blocks.codeBlocks.filter((b) => b.line >= range.start && b.line < range.end);
}

// Sticky and tried only at `[`, so the scan stays linear; labels are capped in length.
const FOOTNOTE_REF = /\[\^[^\]\s]{1,256}\](?!:)/y;

/** Removes footnote references (with any spaces before them) outside inline code spans. */
function stripRefs(line: string): string {
  const out: string[] = []; // single characters, and whole code spans
  let i = 0;
  const unclosed = new Set<number>(); // backtick run lengths with no closing run further on
  while (i < line.length) {
    const ch = line[i] as string;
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
      out.push(line.slice(i, to));
      i = to;
      continue;
    }
    if (ch === "[") {
      FOOTNOTE_REF.lastIndex = i;
      if (FOOTNOTE_REF.test(line)) {
        while (out.at(-1) === " " || out.at(-1) === "\t") out.pop();
        i = FOOTNOTE_REF.lastIndex;
        continue;
      }
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

/**
 * Removes footnote definitions (with their continuation lines) and footnote references
 * (`[^id]`, with any spaces before them) outside code. Text inside fenced and indented code
 * blocks and inline code spans is kept.
 */
export function stripFootnotes(text: string): string {
  const blocks = scanMarkdown(text);
  // Per line: 0 text, 1 code (kept as written), 2 footnote definition (dropped).
  const kind = new Uint8Array(blocks.lines.length);
  const mark = (start: number, end: number, k: number) => kind.fill(k, start, end);
  for (const block of blocks.codeBlocks) mark(block.line, block.end, 1);
  for (const range of blocks.indentedCode) mark(range.start, range.end, 1);
  for (const def of blocks.footnoteDefs) mark(def.line, def.end, 2);
  const out: string[] = [];
  blocks.lines.forEach((line, j) => {
    if (kind[j] === 2) return;
    if (kind[j] === 1 || j < blocks.start || !line.includes("[^")) {
      out.push(line);
      return;
    }
    out.push(stripRefs(line));
  });
  return out.join("\n");
}

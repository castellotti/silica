// Text edits by position: a file is changed by replacing byte ranges of the original, never by
// rendering it again, so everything outside an edit stays as it was.

/** Replace `text.slice(start, end)` with `text`. An insertion has `start === end`. */
export interface Splice {
  start: number;
  end: number;
  text: string;
}

/**
 * Applies splices to the original text. They must not overlap; insertions at one position keep
 * the order they were given in.
 */
export function applySplices(text: string, splices: readonly Splice[]): string {
  const sorted = [...splices].sort((a, b) => a.start - b.start || a.end - b.end);
  let out = "";
  let at = 0;
  for (const s of sorted) {
    if (s.start < at) throw new Error("internal error: overlapping edits");
    out += text.slice(at, s.start) + s.text;
    at = s.end;
  }
  return out + text.slice(at);
}

/** The line ending the text uses (the first one found), `\n` when it has none. */
export function newlineOf(text: string): string {
  const m = /\r\n?|\n/.exec(text);
  return m ? m[0] : "\n";
}

/** Offset of the start of every line; the same lines `splitLines` gives. */
export function lineStarts(text: string): number[] {
  const starts = [0];
  const eol = /\r\n?|\n/g;
  for (let m = eol.exec(text); m !== null; m = eol.exec(text)) starts.push(m.index + m[0].length);
  return starts;
}

/** Offset of the end of the line holding `pos` (before its line ending). */
export function lineEnd(text: string, pos: number): number {
  let i = pos;
  while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
  return i;
}

/** Offset of the start of the line holding `pos`. */
export function lineStart(text: string, pos: number): number {
  let i = pos;
  while (i > 0 && text[i - 1] !== "\n" && text[i - 1] !== "\r") i--;
  return i;
}

/** Column (in characters) of `pos` within its line. */
export function columnOf(text: string, pos: number): number {
  return pos - lineStart(text, pos);
}

/** Lines of `text` joined with `nl`, every line after the first prefixed with `indent` spaces. */
export function indentRest(text: string, indent: number, nl: string): string {
  return text.split("\n").join(nl + " ".repeat(indent));
}

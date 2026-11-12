import { sha256Hex } from "./hash.ts";

/**
 * Canonical form of text before comparison and hashing:
 * Unicode NFC; CRLF and CR to LF; trailing whitespace stripped from every line; runs of blank
 * lines collapsed to one; leading and trailing blank lines removed. Leading indentation of the
 * first line is kept (it matters in code). Idempotent.
 */
export function normalise(text: string): string {
  return (
    text
      .normalize("NFC")
      .replace(/\r\n?/g, "\n")
      .split("\n")
      // Per line, so long whitespace runs cost linear time (a regex with a lookahead is quadratic).
      // `trimEnd` strips exactly what `\s` matches, and no line holds a `\n`.
      .map((line) => line.trimEnd())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      // Runs are at most two newlines here, so the anchored trim stays cheap.
      .replace(/^\n+|\n+$/g, "")
  );
}

/** SHA-256 (lowercase hex) of the normalised text. */
export function contentHash(text: string): string {
  return sha256Hex(normalise(text));
}

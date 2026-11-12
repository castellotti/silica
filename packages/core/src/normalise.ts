import { sha256Hex } from "./hash.ts";

/**
 * Canonical form of text before comparison and hashing:
 * Unicode NFC; CRLF and CR to LF; trailing whitespace stripped from every line; runs of blank
 * lines collapsed to one; leading and trailing blank lines removed. Leading indentation of the
 * first line is kept (it matters in code). Idempotent.
 */
export function normalise(text: string): string {
  return text
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+(?=\n|$)/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");
}

/** SHA-256 (lowercase hex) of the normalised text. */
export function contentHash(text: string): string {
  return sha256Hex(normalise(text));
}

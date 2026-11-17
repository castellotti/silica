import { contentHash, normalise, sha256Hex } from "@castellotti/core";
import { describe, expect, it } from "vitest";

describe("normalise", () => {
  it.each([
    ["CRLF to LF", "a\r\nb\r\n", "a\nb"],
    ["lone CR to LF", "a\rb", "a\nb"],
    ["trailing spaces and tabs per line", "a  \t\nb \n", "a\nb"],
    ["trailing non-breaking space", "a\u00a0\nb", "a\nb"],
    ["collapses blank runs to one", "a\n\n\n\nb", "a\n\nb"],
    ["whitespace-only lines count as blank", "a\n  \n\t\n\nb", "a\n\nb"],
    ["trims leading and trailing blank lines", "\n\n  \na\n\n\n", "a"],
    ["keeps first-line indentation", "\n    npm start\n", "    npm start"],
    ["keeps inner indentation", "x:\n  y: 1", "x:\n  y: 1"],
    ["NFC composes decomposed accents", "cafe\u0301", "caf\u00e9"],
    ["U+2028 is not treated as a line break", "a \u2028b", "a \u2028b"],
    ["empty stays empty", "", ""],
    ["blank becomes empty", " \n\t\r\n", ""],
  ])("%s", (_name, input, expected) => {
    expect(normalise(input)).toBe(expected);
  });

  it("is idempotent", () => {
    const samples = [
      "a\r\n\r\n\r\nb  \n",
      "\u00a0\n x \u2003\n\n\n\ny\r",
      "cafe\u0301\n\n\n",
      "  lead\n\n\n  mid  \n\t\n",
      "\r\r\r",
    ];
    // Plus pseudo-random mixes of the characters normalisation cares about.
    const alphabet = ["a", " ", "\t", "\n", "\r", "\r\n", "\u0301", "e", "\u00a0", "\u2028"];
    let seed = 7;
    for (let n = 0; n < 300; n++) {
      let s = "";
      for (let i = 0; i < 24; i++) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        s += alphabet[seed % alphabet.length];
      }
      samples.push(s);
    }
    for (const s of samples) {
      const once = normalise(s);
      expect(normalise(once)).toBe(once);
    }
  });

  it("hashes the normalised text", () => {
    expect(contentHash("a\r\nb  \n\n\n")).toBe(sha256Hex("a\nb"));
    expect(contentHash("x")).not.toBe(contentHash("y"));
  });
});

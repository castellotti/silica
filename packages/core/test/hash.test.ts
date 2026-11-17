import { createHash } from "node:crypto";
import { sha256, sha256Hex, utf8Encode } from "@castellotti/core";
import { describe, expect, it } from "vitest";

const nodeHex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

describe("sha256Hex", () => {
  // Published test vectors (FIPS 180-4 examples and the NIST CAVP short/long messages).
  it.each([
    ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
    [
      "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    ],
    [
      "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu",
      "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1",
    ],
    ["a".repeat(1_000_000), "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"],
  ])("matches the published vector for a %#", (input, expected) => {
    expect(sha256Hex(input)).toBe(expected);
  });

  it("matches node:crypto across every padding boundary", () => {
    // Lengths 0..200 cover messages that end just before, at, and after each 64-byte block edge.
    for (let n = 0; n <= 200; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 31 + n) & 0xff);
      expect(Buffer.from(sha256(bytes)).toString("hex")).toBe(nodeHex(bytes));
    }
  });

  it("hashes the UTF-8 encoding of non-ASCII text", () => {
    const text = "café — 東京 — 🦊";
    expect(sha256Hex(text)).toBe(nodeHex(Buffer.from(text, "utf8")));
  });

  it("changes when a single character changes", () => {
    expect(sha256Hex("version 1.2.3")).not.toBe(sha256Hex("version 1.2.4"));
  });
});

describe("utf8Encode", () => {
  it.each([
    ["ascii", "plain text"],
    ["two-byte", "café ñ"],
    ["three-byte", "東京 €"],
    ["four-byte (surrogate pair)", "🦊 𝄞"],
    ["lone high surrogate", "a\uD800b"],
    ["lone low surrogate", "a\uDC00b"],
    ["high surrogate at end", "end\uD83E"],
    ["reversed pair", "\uDC00\uD800"],
  ])("matches TextEncoder for %s", (_name, text) => {
    expect(utf8Encode(text)).toEqual(new TextEncoder().encode(text));
  });
});

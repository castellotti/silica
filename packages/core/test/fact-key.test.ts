import { formatFactKey, isFactKey, parseFactKey } from "@castellotti/core";
import { describe, expect, it } from "vitest";

describe("fact keys", () => {
  it.each([
    ["services/service-a#run-locally", "services/service-a", "run-locally"],
    ["glossary#term-1", "glossary", "term-1"],
    ["a/b/c.d#x", "a/b/c.d", "x"],
  ])("round-trips %s", (key, concept, fact) => {
    const parsed = parseFactKey(key);
    expect(parsed).toEqual({ ok: true, concept, fact, key });
    expect(formatFactKey(concept, fact)).toBe(key);
    expect(isFactKey(key)).toBe(true);
  });

  it.each([
    ["no-hash", "missing '#'"],
    ["#fact", "concept id is empty"],
    ["concept#", "fact id"],
    ["concept#Upper", "fact id"],
    ["concept#under_score", "fact id"],
    ["concept#a#b", "fact id"],
    ["/abs#x", "starts or ends with '/'"],
    ["dir/#x", "starts or ends with '/'"],
    ["a//b#x", "empty path segment"],
    ["a/../b#x", "'..'"],
    ["./a#x", "'.'"],
    ["a\\b#x", "backslash"],
    ["concept.md#x", ".md"],
    ["con\u0007cept#x", "control character"],
  ])("rejects %j", (key, reason) => {
    const parsed = parseFactKey(key);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain(reason);
    expect(isFactKey(key)).toBe(false);
  });

  it("refuses to format invalid parts", () => {
    expect(() => formatFactKey("a/../b", "x")).toThrow(/concept id/);
    expect(() => formatFactKey("a", "Bad")).toThrow(/fact id/);
  });

  it("rejects non-strings", () => {
    expect(isFactKey(42)).toBe(false);
    expect(isFactKey(undefined)).toBe(false);
  });
});

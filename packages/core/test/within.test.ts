import { MAX_WITHIN, MAX_WITHIN_PREFIX, withinMatcher, withinProblem } from "@castellotti/core";
import { describe, expect, it } from "vitest";

describe("withinMatcher", () => {
  it("holds the concept equal to a prefix and its children", () => {
    expect(withinMatcher(["turns/abc"])("turns/abc")).toBe(true);
    expect(withinMatcher(["turns/abc"])("turns/abc/x")).toBe(true);
    expect(withinMatcher(["turns"])("turns/abc/x/y")).toBe(true);
  });

  it("matches whole segments only", () => {
    expect(withinMatcher(["a/b"])("a/bc")).toBe(false);
    expect(withinMatcher(["a/b/"])("a/bc/x")).toBe(false);
    expect(withinMatcher(["turns/abc"])("turns/abcd/x")).toBe(false);
    expect(withinMatcher(["a/b"])("a")).toBe(false);
  });

  it("removes one trailing slash from a prefix", () => {
    expect(withinMatcher(["turns/abc/"])("turns/abc")).toBe(true);
    expect(withinMatcher(["turns/abc/"])("turns/abc/x")).toBe(true);
    expect(withinMatcher(["turns/"])("turns/x")).toBe(true);
  });

  it("holds nothing with an empty list", () => {
    expect(withinMatcher([])("a")).toBe(false);
  });

  it("holds a concept within any one of several prefixes", () => {
    const inScope = withinMatcher(["sessions/s1", "turns/s1/", "turns/s2/p3"]);
    expect(
      ["sessions/s1", "turns/s1/p1", "turns/s2/p3", "turns/s2/p4", "turns/s3/p1"].map(inScope),
    ).toEqual([true, true, true, false, false]);
  });
});

describe("withinProblem", () => {
  it("accepts prefixes inside the limits", () => {
    expect(withinProblem([])).toBeUndefined();
    expect(withinProblem(["turns/", "a", "x".repeat(MAX_WITHIN_PREFIX)])).toBeUndefined();
    expect(withinProblem(Array.from({ length: MAX_WITHIN }, (_, i) => `t/${i}`))).toBeUndefined();
    expect(withinProblem(["a..b/c"])).toBeUndefined();
  });

  it("refuses too many prefixes, naming the limit", () => {
    const many = Array.from({ length: MAX_WITHIN + 1 }, (_, i) => `t/${i}`);
    expect(withinProblem(many)).toContain(`at most ${MAX_WITHIN}`);
  });

  it("refuses an empty or too long prefix, naming the limit", () => {
    expect(withinProblem([""])).toContain(`1 to ${MAX_WITHIN_PREFIX} characters`);
    expect(withinProblem(["x".repeat(MAX_WITHIN_PREFIX + 1)])).toContain(
      `1 to ${MAX_WITHIN_PREFIX} characters`,
    );
  });

  it("refuses a leading slash and a '..' segment", () => {
    expect(withinProblem(["/turns"])).toContain("must not start with '/'");
    expect(withinProblem(["turns/../x"])).toContain("'..' segment");
    expect(withinProblem([".."])).toContain("'..' segment");
    expect(withinProblem(["turns/.."])).toContain("'..' segment");
  });
});

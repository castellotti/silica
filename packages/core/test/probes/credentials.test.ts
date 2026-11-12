// Adversarial probes: credentials and unsafe locations must never be accepted into a recipe.
import {
  parseFactKey,
  type Validation,
  validateExtract,
  validateLocus,
  validateSourceRecipe,
  validateXSilica,
} from "@silica/core";
import { describe, expect, it } from "vitest";

function expectError(result: Validation<unknown>, path: string, text: string): void {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.errors).toContainEqual({ path, message: expect.stringContaining(text) });
}

const http = (url: string) => validateSourceRecipe({ kind: "http", url });

describe("credentials in recipes", () => {
  it.each([
    [
      { kind: "http", url: "https://x.example.com/a", headers: { Authorization: "Bearer abc" } },
      "source.headers",
    ],
    [{ kind: "http", url: "https://x.example.com/a", apiKey: "abc" }, "source.apiKey"],
    [
      { kind: "http", url: "https://x.example.com/a", client_secret: "abc" },
      "source.client_secret",
    ],
    [
      { kind: "http", url: "https://x.example.com/a", extra: { nested: { privateToken: "x" } } },
      "source.extra.nested.privateToken",
    ],
    [{ kind: "git", repo: "https://github.com/o/r", path: "a", Password: "x" }, "source.Password"],
  ])("rejects a credential-like key at any depth (%#)", (value, path) => {
    expectError(validateSourceRecipe(value), path, "must not hold credentials");
  });

  it("still only warns on unknown keys that are not credential-like", () => {
    const result = validateSourceRecipe({
      kind: "http",
      url: "https://x.example.com/a",
      note: "mirror",
    });
    expect(result.ok).toBe(true);
    expect(result.warnings).toContainEqual({
      path: "source.note",
      message: expect.stringContaining("unknown key"),
    });
  });

  it.each([
    "https://h.example.com/a?client_secret=abc",
    "https://h.example.com/a?X-Amz-Signature=abc",
    "https://h.example.com/a?private_token=abc",
    "https://h.example.com/a#access_token=abc",
    "https://h.example.com/a?page=1&apiKey=abc",
    "https://h.example.com/a?%74oken=abc",
  ])("rejects a credential parameter in %s", (url) => {
    expectError(http(url), "source.url", "credentials");
  });

  it.each([
    "https://h.example.com/a?page=2",
    "https://h.example.com/a?keyword=x&monkey=1",
    "https://h.example.com/a#section-2",
  ])("accepts ordinary parameters in %s", (url) => {
    expect(http(url).ok).toBe(true);
  });

  it.each([
    "ssh://ghp_abcdef123456@github.com/o/r",
    "ssh://glpat-abcdef@gitlab.example.com/o/r",
    "ssh://Some-Very-Long-User-Name-That-Looks-Like-A-Token-1234567890@github.com/o/r",
    "ssh://git:pw@github.com/o/r",
  ])("rejects a token in the ssh user slot: %s", (repo) => {
    expectError(
      validateSourceRecipe({ kind: "git", repo, path: "a" }),
      "source.repo",
      "credentials",
    );
  });

  it("accepts a conventional ssh user", () => {
    expect(
      validateSourceRecipe({ kind: "git", repo: "ssh://git@github.com/o/r.git", path: "a" }).ok,
    ).toBe(true);
  });
});

describe("paths", () => {
  it.each([
    ["..\\..\\etc\\passwd", "'/' separators"],
    ["C:/x", "relative"],
    ["c:x", "relative"],
    ["/etc/passwd", "relative"],
    ["a/../../b", "'..'"],
  ])("rejects git path %j", (path, text) => {
    expectError(
      validateSourceRecipe({ kind: "git", repo: "https://github.com/o/r", path }),
      "source.path",
      text,
    );
  });

  it.each([["con\u0085cept#x"], ["con\u2028cept#x"], ["con\u2029cept#x"], ["con\u0000cept#x"]])(
    "rejects control and separator characters in concept ids (%#)",
    (key) => {
      expect(parseFactKey(key)).toEqual({
        ok: false,
        error: expect.stringContaining("control character"),
      });
    },
  );
});

describe("extract and x-silica edge cases", () => {
  it("validates a regex pattern together with its flags", () => {
    expect(validateExtract({ kind: "regex", pattern: "a{" }).ok).toBe(true);
    expectError(
      validateExtract({ kind: "regex", pattern: "a{", flags: "u" }),
      "extract.pattern",
      "with these flags",
    );
  });

  it("does not treat Object.prototype names as defined sources", () => {
    const result = validateXSilica({
      v: 1,
      facts: [{ id: "a", at: { body: true }, source: "toString" }],
    });
    expect(result.ok).toBe(true);
    expect(result.warnings).toContainEqual({
      path: "x-silica.facts[0].source",
      message: expect.stringContaining("no recipe"),
    });
  });

  it("accepts unknown keys in a locus with a warning (forward compatible)", () => {
    const result = validateLocus({ codeblock: { section: "B", index: 0, extra: 1 }, future: true });
    expect(result.ok).toBe(true);
    expect(result.warnings.map((w) => w.path)).toEqual(["at.future", "at.codeblock.extra"]);
  });
});

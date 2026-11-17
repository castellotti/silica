import { extract } from "@castellotti/core";
import { describe, expect, it } from "vitest";
import { makefileScanner, packageJsonScanner } from "../src/index.ts";

const PKG = JSON.stringify({
  name: "svc",
  version: "1.2.3",
  scripts: { build: "tsc -b", "test:unit": "vitest run", "a/b": "echo ab", broken: 5 },
});
const MAKEFILE = [
  "CC := gcc",
  "VERSION ?= 1",
  ".PHONY: build test",
  "",
  "build: deps",
  "\t$(CC) -o app main.c",
  "",
  "test:",
  "\t./app --self-test",
  "\t./app --check",
  "",
  "build: again",
  "\ttrue",
  "",
].join("\n");

describe("package.json scanner", () => {
  it("proposes the name, the version and one fact per script", () => {
    const r = packageJsonScanner.scan(PKG, {});
    expect(r.title).toBe("svc");
    expect(r.facts.map((f) => f.id)).toEqual([
      "package-name",
      "package-version",
      "script-build",
      "script-test-unit",
      "script-a-b",
    ]);
    expect(r.facts[3]?.at).toEqual({ section: "Script: test:unit" });
    expect(r.skipped).toEqual([{ what: "script broken", reason: "it is not a command string" }]);
  });

  it("proposes only what can be extracted again, even for odd names", () => {
    for (const f of packageJsonScanner.scan(PKG, {}).facts) {
      expect(extract(f.extract, PKG, { allowRegex: false })).toMatchObject({ ok: true });
    }
    expect(packageJsonScanner.scan(PKG, {}).facts[4]?.extract).toEqual({
      kind: "json-pointer",
      pointer: "/scripts/a~1b",
    });
  });

  it("makes no version fact for an empty version", () => {
    expect(packageJsonScanner.scan('{"name":"a","version":""}', {}).facts.map((f) => f.id)).toEqual(
      ["package-name"],
    );
  });

  it("reports text that is not a JSON object", () => {
    expect(packageJsonScanner.scan("{", {}).skipped[0]?.reason).toBe("it is not valid JSON");
    expect(packageJsonScanner.scan("[]", {}).skipped[0]?.reason).toBe("it is not a JSON object");
  });
});

describe("Makefile scanner", () => {
  it("proposes the recipe of each target, and not variables or special targets", () => {
    const r = makefileScanner.scan(MAKEFILE, { allowRegex: true });
    expect(r.facts.map((f) => f.id)).toEqual(["target-build", "target-test"]);
    const value = (i: number) => {
      const f = r.facts[i];
      const got = f && extract(f.extract, MAKEFILE, { allowRegex: true });
      return got?.ok ? { ok: true, value: got.value.trimEnd() } : got;
    };
    expect(value(0)).toEqual({ ok: true, value: "\t$(CC) -o app main.c" });
    expect(value(1)).toEqual({ ok: true, value: "\t./app --self-test\n\t./app --check" });
    expect(r.skipped).toEqual([{ what: "target build", reason: "it is defined more than once" }]);
  });

  it("leaves out a target with no recipe, and keeps blank lines inside a recipe", () => {
    const text = "all: build test\n\nbuild:\n\tgo build\n\n\tgo vet\n";
    const r = makefileScanner.scan(text, { allowRegex: true });
    expect(r.facts.map((f) => f.id)).toEqual(["target-build"]);
    expect(r.skipped).toEqual([{ what: "target all", reason: "it has no recipe" }]);
    const f = r.facts[0];
    const got = f && extract(f.extract, text, { allowRegex: true });
    expect(got?.ok && got.value.trimEnd()).toBe("\tgo build\n\n\tgo vet");
  });

  it("makes no fact without the regex extractor, and says why", () => {
    const r = makefileScanner.scan(MAKEFILE, { allowRegex: false });
    expect(r.facts).toEqual([]);
    expect(r.skipped[0]?.reason).toMatch(/allowRegexExtractor/);
  });
});

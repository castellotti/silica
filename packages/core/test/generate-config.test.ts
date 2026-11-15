import { describe, expect, it } from "vitest";
import { conceptIdFor, recipeFor, scannerForFile, validateGenerateConfig } from "../src/index.ts";

const ok = (raw: unknown) => {
  const r = validateGenerateConfig(raw);
  if (!r.ok) throw new Error(r.errors.map((e) => `${e.path}: ${e.message}`).join("; "));
  return r.value;
};
const errors = (raw: unknown) => {
  const r = validateGenerateConfig(raw);
  return r.ok ? [] : r.errors.map((e) => `${e.path}: ${e.message}`);
};

const one = (source: Record<string, unknown>) => ({ v: 1, sources: [source] });
const FILE = { kind: "file", path: "docs/a.md" };

describe("generate configuration", () => {
  it("reads a file source with the defaults", () => {
    expect(ok(one({ from: FILE, concept: "docs/a" }))).toEqual({
      v: 1,
      pin: true,
      sources: [
        {
          from: FILE,
          concept: "docs/a",
          type: "Document",
          sourceId: "source",
          facts: [],
        },
      ],
    });
  });

  it("reads a glob over a directory, and declared facts for one file", () => {
    const config = ok({
      v: 1,
      pin: false,
      sources: [
        { from: { kind: "file", dir: "docs", glob: "**/*.md" }, concept: "d/{path}" },
        {
          from: { kind: "file", path: "c.json" },
          concept: "c",
          facts: [
            { id: "port", at: { field: "port" }, extract: { kind: "json-pointer", pointer: "/p" } },
          ],
        },
      ],
    });
    expect(config.pin).toBe(false);
    expect(config.sources[1]?.scanners).toEqual([]);
    expect(config.sources[1]?.facts[0]).toEqual({
      id: "port",
      at: { field: "port" },
      extract: { kind: "json-pointer", pointer: "/p" },
    });
  });

  it.each([
    ["no version", { sources: [] }, "v: must be 1"],
    ["no sources", { v: 1, sources: [] }, "sources: lists no sources"],
    ["an unknown key", one({ from: FILE, concept: "a", colour: "red" }), 'unknown key "colour"'],
    [
      "a path and a glob",
      one({ from: { kind: "file", path: "a", dir: "b", glob: "*" }, concept: "a" }),
      "not both",
    ],
    [
      "a glob without a dir",
      one({ from: { kind: "file", glob: "*" }, concept: "a" }),
      "go together",
    ],
    ["a source with no location", one({ from: { kind: "file" }, concept: "a" }), "name 'path'"],
    [
      "a glob and a fixed concept",
      one({ from: { kind: "file", dir: "d", glob: "*" }, concept: "a" }),
      "needs {stem} or {path}",
    ],
    ["a bad concept id", one({ from: FILE, concept: "a/../b" }), "the concept id"],
    ["a bad source id", one({ from: FILE, concept: "a", sourceId: "Bad Id" }), "lowercase letters"],
    ["no scanner and no facts", one({ from: FILE, concept: "a", scanners: [] }), "makes nothing"],
    [
      "an unknown scanner",
      one({ from: FILE, concept: "a", scanners: ["xml"] }),
      "must be one of markdown",
    ],
    [
      "codeblocks without the markdown scanner",
      one({
        from: FILE,
        concept: "a",
        codeblocks: ["x"],
        scanners: [],
        facts: [{ id: "f", at: { section: "S" }, extract: { kind: "whole" } }],
      }),
      "markdown scanner only",
    ],
    [
      "declared facts under a glob",
      one({
        from: { kind: "file", dir: "d", glob: "*" },
        concept: "a/{stem}",
        facts: [{ id: "f", at: { section: "S" }, extract: { kind: "whole" } }],
      }),
      "for one file",
    ],
    [
      "a declared fact with no extractor",
      one({ from: FILE, concept: "a", facts: [{ id: "f", at: { section: "S" } }] }),
      "extract: is required",
    ],
    [
      "a declared fact with a bad id",
      one({
        from: FILE,
        concept: "a",
        facts: [{ id: "F!", at: { section: "S" }, extract: { kind: "whole" } }],
      }),
      "id",
    ],
    [
      "a git source that is not a recipe",
      one({ from: { kind: "git", path: "a.md" }, concept: "a" }),
      "repo",
    ],
  ])("rejects %s", (_name, raw, message) => {
    expect(errors(raw).join("\n")).toContain(message);
  });
});

describe("default scanner", () => {
  it.each([
    ["snapshots/package.json", "package-json"],
    ["build/Makefile", "makefile"],
    ["docs/readme.md", "markdown"],
  ])("%s gets %s", (path, scanner) => {
    expect(scannerForFile(path)).toBe(scanner);
    expect(
      ok(one({ from: { kind: "file", path }, concept: "a" })).sources[0]?.scanners,
    ).toBeUndefined();
  });
});

describe("concept ids and recipes", () => {
  it.each([
    ["docs/{stem}", "guide/intro.md", "docs/intro"],
    ["docs/{path}", "guide/intro.md", "docs/guide/intro"],
    ["fixed", "a.md", "fixed"],
    ["{stem}-{stem}", "a.b.md", "a.b-a.b"],
  ])("%s for %s is %s", (template, rel, id) => {
    expect(conceptIdFor(template, rel)).toBe(id);
  });

  it("builds the recipe of each file of a source", () => {
    expect(recipeFor({ kind: "file", dir: "docs", glob: "*.md" }, "a.md")).toEqual({
      kind: "file",
      path: "docs/a.md",
    });
    expect(recipeFor({ kind: "file", dir: ".", glob: "*.md" }, "a.md")).toEqual({
      kind: "file",
      path: "a.md",
    });
    expect(
      recipeFor(
        { kind: "git", repo: "https://h/o/r", ref: "main", dir: "docs", glob: "*" },
        "a.md",
      ),
    ).toEqual({ kind: "git", repo: "https://h/o/r", ref: "main", path: "docs/a.md" });
    expect(recipeFor({ kind: "http", url: "https://h/x" })).toEqual({
      kind: "http",
      url: "https://h/x",
    });
  });
});

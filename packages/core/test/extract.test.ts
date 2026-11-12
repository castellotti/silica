import {
  canonicalValue,
  type Extract,
  type ExtractOptions,
  extract,
  MAX_EXTRACT_INPUT,
  MAX_REGEX_INPUT,
  parseJsonPointer,
} from "@silica/core";
import { describe, expect, it } from "vitest";

const md = (...lines: string[]) => lines.join("\n");
const options: ExtractOptions = { allowRegex: true };

const readme = md(
  "# service-a",
  "",
  "A small service.",
  "",
  "## Running locally",
  "",
  "```sh",
  "npm install",
  "```",
  "",
  "```sh",
  "npm start",
  "```",
  "",
  "### Ports",
  "",
  "Listens on 8787.",
  "",
  "## Deploy",
  "",
  "<!-- begin:deploy -->",
  "Push to main.",
  "<!-- end:deploy -->",
);

const pkg = JSON.stringify({
  name: "service-a",
  version: "1.2.3",
  engines: { node: ">=22" },
  scripts: { start: "node ." },
  "a/b": 1,
  "m~n": 2,
  list: [10, 20],
});

type Row = [string, Extract, string, string];

describe("extractors: values", () => {
  it.each<Row>([
    ["whole", { kind: "whole" }, "abc\n", "abc\n"],
    [
      "md-section with subsections",
      { kind: "md-section", heading: "Running locally" },
      readme,
      md(
        "",
        "```sh",
        "npm install",
        "```",
        "",
        "```sh",
        "npm start",
        "```",
        "",
        "### Ports",
        "",
        "Listens on 8787.",
        "",
      ),
    ],
    [
      "md-section at a level",
      { kind: "md-section", heading: "Ports", level: 3 },
      readme,
      md("", "Listens on 8787.", ""),
    ],
    [
      "md-section, last section",
      { kind: "md-section", heading: "Deploy" },
      readme,
      md("", "<!-- begin:deploy -->", "Push to main.", "<!-- end:deploy -->"),
    ],
    [
      "md-codeblock 0",
      { kind: "md-codeblock", heading: "Running locally", index: 0 },
      readme,
      "npm install",
    ],
    [
      "md-codeblock 1",
      { kind: "md-codeblock", heading: "Running locally", index: 1 },
      readme,
      "npm start",
    ],
    ["json-pointer string", { kind: "json-pointer", pointer: "/version" }, pkg, "1.2.3"],
    ["json-pointer nested", { kind: "json-pointer", pointer: "/engines/node" }, pkg, ">=22"],
    ["json-pointer number", { kind: "json-pointer", pointer: "/list/1" }, pkg, "20"],
    ["json-pointer ~1", { kind: "json-pointer", pointer: "/a~1b" }, pkg, "1"],
    ["json-pointer ~0", { kind: "json-pointer", pointer: "/m~0n" }, pkg, "2"],
    [
      "json-pointer object",
      { kind: "json-pointer", pointer: "/scripts" },
      pkg,
      '{\n  "start": "node ."\n}',
    ],
    ["json-pointer root of a string", { kind: "json-pointer", pointer: "" }, '"x"', "x"],
    [
      "text-between",
      { kind: "text-between", start: "<!-- begin:deploy -->", end: "<!-- end:deploy -->" },
      readme,
      "\nPush to main.\n",
    ],
    [
      "text-between, end after start",
      { kind: "text-between", start: "[", end: "]" },
      "] [a] ]",
      "a",
    ],
    ["regex, group 1 by default", { kind: "regex", pattern: "on (\\d+)" }, readme, "8787"],
    ["regex, whole match without groups", { kind: "regex", pattern: "\\d{4}" }, readme, "8787"],
    [
      "regex, explicit group 0",
      { kind: "regex", pattern: "on (\\d+)", group: 0 },
      readme,
      "on 8787",
    ],
    ["regex, flags", { kind: "regex", pattern: "^push to (\\w+)", flags: "im" }, readme, "main"],
  ])("%s", (_name, spec, text, value) => {
    expect(extract(spec, text, options)).toEqual({ ok: true, value });
  });
});

describe("extractors: failures", () => {
  it.each<[string, Extract, string, string, string]>([
    ["missing heading", { kind: "md-section", heading: "Install" }, readme, "not-found", "Install"],
    [
      "heading case differs",
      { kind: "md-section", heading: "running locally" },
      readme,
      "not-found",
      "no heading",
    ],
    [
      "heading at the wrong level",
      { kind: "md-section", heading: "Ports", level: 2 },
      readme,
      "not-found",
      "level 2",
    ],
    [
      "heading only inside code",
      { kind: "md-section", heading: "x" },
      md("```", "# x", "```"),
      "not-found",
      "no heading",
    ],
    [
      "code block index too high",
      { kind: "md-codeblock", heading: "Running locally", index: 2 },
      readme,
      "not-found",
      "no code block 2",
    ],
    [
      "code block heading missing",
      { kind: "md-codeblock", heading: "Build", index: 0 },
      readme,
      "not-found",
      "no heading",
    ],
    [
      "code block in another section",
      { kind: "md-codeblock", heading: "Deploy", index: 0 },
      readme,
      "not-found",
      "no code block",
    ],
    ["missing key", { kind: "json-pointer", pointer: "/nope" }, pkg, "not-found", "/nope"],
    [
      "index out of range",
      { kind: "json-pointer", pointer: "/list/2" },
      pkg,
      "not-found",
      "not found",
    ],
    [
      "non-numeric index",
      { kind: "json-pointer", pointer: "/list/x" },
      pkg,
      "not-found",
      "not found",
    ],
    [
      "leading zero index",
      { kind: "json-pointer", pointer: "/list/01" },
      pkg,
      "not-found",
      "not found",
    ],
    ["'-' index", { kind: "json-pointer", pointer: "/list/-" }, pkg, "not-found", "not found"],
    [
      "through a scalar",
      { kind: "json-pointer", pointer: "/version/x" },
      pkg,
      "not-found",
      "not found",
    ],
    [
      "prototype key",
      { kind: "json-pointer", pointer: "/constructor" },
      pkg,
      "not-found",
      "not found",
    ],
    [
      "bad pointer syntax",
      { kind: "json-pointer", pointer: "version" },
      pkg,
      "invalid-spec",
      "RFC 6901",
    ],
    [
      "bad pointer escape",
      { kind: "json-pointer", pointer: "/a~2" },
      pkg,
      "invalid-spec",
      "RFC 6901",
    ],
    [
      "not JSON, no YAML parser",
      { kind: "json-pointer", pointer: "/a" },
      "a: 1",
      "invalid-input",
      "no YAML parser",
    ],
    [
      "start anchor not found",
      { kind: "text-between", start: "<!-- begin:x -->", end: "-->" },
      readme,
      "not-found",
      "start anchor",
    ],
    [
      "end anchor only before start",
      { kind: "text-between", start: "b", end: "a" },
      "a b",
      "not-found",
      "end anchor",
    ],
    ["empty anchor", { kind: "text-between", start: "", end: "a" }, "a", "invalid-spec", "empty"],
    [
      "regex no match",
      { kind: "regex", pattern: "port (\\d+)" },
      readme,
      "not-found",
      "did not match",
    ],
    [
      "regex missing group",
      { kind: "regex", pattern: "on (\\d+)", group: 2 },
      readme,
      "invalid-spec",
      "no capture group 2",
    ],
    [
      "regex group did not participate",
      { kind: "regex", pattern: "(x)|(\\d+)" },
      "42",
      "not-found",
      "did not participate",
    ],
    ["regex invalid pattern", { kind: "regex", pattern: "a(" }, "a", "invalid-spec", "not a valid"],
    [
      "regex invalid with u flag",
      { kind: "regex", pattern: "a{", flags: "u" },
      "a{",
      "invalid-spec",
      "not a valid",
    ],
    [
      "regex global flag",
      { kind: "regex", pattern: "a", flags: "g" },
      "a",
      "invalid-spec",
      "flags",
    ],
    [
      "regex duplicate flag",
      { kind: "regex", pattern: "a", flags: "ii" },
      "a",
      "invalid-spec",
      "at most once",
    ],
    [
      "regex pattern too long",
      { kind: "regex", pattern: "a".repeat(513) },
      "a",
      "invalid-spec",
      "longer than",
    ],
  ])("%s", (_name, spec, text, code, message) => {
    expect(extract(spec, text, options)).toEqual({
      ok: false,
      code,
      message: expect.stringContaining(message),
    });
  });

  it("refuses the regex extractor unless the store enables it", () => {
    expect(extract({ kind: "regex", pattern: "a" }, "a", { allowRegex: false })).toMatchObject({
      ok: false,
      code: "disabled",
    });
  });

  it.each<Extract>([
    { kind: "whole" },
    { kind: "md-section", heading: "A" },
    { kind: "json-pointer", pointer: "" },
    { kind: "text-between", start: "a", end: "b" },
  ])("refuses input over the cap: %j", (spec) => {
    const text = "x".repeat(MAX_EXTRACT_INPUT + 1);
    expect(extract(spec, text, options)).toMatchObject({ ok: false, code: "too-large" });
  });

  it("counts the cap in UTF-8 bytes, not characters", () => {
    const text = "é".repeat(MAX_EXTRACT_INPUT / 2 + 1); // 2 bytes each
    expect(extract({ kind: "whole" }, text, options)).toMatchObject({ code: "too-large" });
    expect(extract({ kind: "whole" }, "é".repeat(MAX_EXTRACT_INPUT / 2), options).ok).toBe(true);
  });

  it("caps the regex extractor's input at a lower limit", () => {
    const spec: Extract = { kind: "regex", pattern: "x" };
    expect(extract(spec, "x".repeat(MAX_REGEX_INPUT), options).ok).toBe(true);
    expect(extract(spec, "x".repeat(MAX_REGEX_INPUT + 1), options)).toMatchObject({
      code: "too-large",
    });
  });
});

describe("json-pointer with YAML", () => {
  const yaml = "image:\n  tag: 1.2.3\n";
  const parseYaml = (text: string) => {
    if (text !== yaml) throw new Error("unexpected");
    return { image: { tag: "1.2.3" } };
  };

  it("uses the injected YAML parser when the input is not JSON", () => {
    expect(
      extract({ kind: "json-pointer", pointer: "/image/tag" }, yaml, { ...options, parseYaml }),
    ).toEqual({ ok: true, value: "1.2.3" });
  });

  it("reports input that neither parser accepts", () => {
    expect(
      extract({ kind: "json-pointer", pointer: "/a" }, "{", { ...options, parseYaml }),
    ).toMatchObject({ ok: false, code: "invalid-input", message: expect.stringContaining("YAML") });
  });

  it("fails closed when the parser returns values that are not plain JSON", () => {
    const withDate = () => ({ at: new Date(0) });
    expect(
      extract({ kind: "json-pointer", pointer: "/at" }, "at: 1970-01-01", {
        ...options,
        parseYaml: withDate,
      }),
    ).toMatchObject({ ok: false, code: "invalid-input" });
  });
});

describe("canonicalValue", () => {
  it.each<[unknown, string]>([
    ["text", "text"],
    [null, "null"],
    [true, "true"],
    [1.5, "1.5"],
    [[1, "a"], '[\n  1,\n  "a"\n]'],
    [{ b: 1, a: { d: 2, c: 3 } }, '{\n  "a": {\n    "c": 3,\n    "d": 2\n  },\n  "b": 1\n}'],
    [[], "[]"],
    [{}, "{}"],
    [
      { 10: 1, 9: 2, b: 3, a: [{}, []] },
      '{\n  "10": 1,\n  "9": 2,\n  "a": [\n    {},\n    []\n  ],\n  "b": 3\n}',
    ],
    [{ 'k"\n': "v\n" }, '{\n  "k\\"\\n": "v\\n"\n}'],
  ])("serialises %j", (value, text) => {
    expect(canonicalValue(value)).toBe(text);
  });

  it("is independent of key order", () => {
    expect(canonicalValue({ a: 1, b: 2 })).toBe(canonicalValue({ b: 2, a: 1 }));
  });

  it.each<[string, unknown]>([
    ["undefined", undefined],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a Date", new Date(0)],
    ["a Map", new Map()],
    ["a bigint", 1n],
    ["a function", () => 1],
    ["a nested undefined", { a: undefined }],
    // biome-ignore lint/suspicious/noSparseArray: a sparse array is the case under test
    ["a sparse array", [1, , 2]],
  ])("rejects %s", (_name, value) => {
    expect(canonicalValue(value)).toBeUndefined();
  });

  it("rejects cycles but accepts shared references", () => {
    const shared = { x: 1 };
    expect(canonicalValue({ a: shared, b: shared })).toBeDefined();
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(canonicalValue(cycle)).toBeUndefined();
  });
});

describe("parseJsonPointer", () => {
  it.each<[string, string[] | undefined]>([
    ["", []],
    ["/", [""]],
    ["/a/b", ["a", "b"]],
    ["/a~1b/c~0d", ["a/b", "c~d"]],
    ["/~01", ["~1"]],
    ["a", undefined],
    ["/~", undefined],
  ])("%j", (pointer, tokens) => {
    expect(parseJsonPointer(pointer)).toEqual(tokens);
  });
});

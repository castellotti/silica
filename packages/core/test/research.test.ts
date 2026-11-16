import { describe, expect, it } from "vitest";
import {
  buildBrief,
  FINDINGS_SCHEMA,
  MAX_FINDINGS,
  parseFindings,
  RESEARCHER_DIRECTIVE,
  sourceHost,
} from "../src/index.ts";

const HTTP = { kind: "http", url: "https://docs.example.com/a#b" };

describe("parseFindings", () => {
  it("reads a list or an object with findings, with or without an extractor", () => {
    const one = { value: "8787", source: HTTP, extract: { kind: "md-section", heading: "Port" } };
    expect(parseFindings([one])).toEqual({ ok: true, findings: [one] });
    expect(parseFindings({ findings: [{ value: "x", source: HTTP }] })).toEqual({
      ok: true,
      findings: [{ value: "x", source: HTTP }],
    });
    expect(parseFindings([])).toEqual({ ok: true, findings: [] });
  });

  it("refuses an answer with anything wrong in it, whole", () => {
    for (const bad of [
      undefined,
      "text",
      { findings: "no" },
      [null],
      [{ value: 7, source: HTTP }],
      [{ value: "  ", source: HTTP }],
      [{ value: "x" }],
      [{ value: "x", source: { kind: "attested" } }],
      [{ value: "x", source: HTTP, extract: { kind: "nope" } }],
      [{ value: "x", source: HTTP }, { value: "y" }],
    ]) {
      expect(parseFindings(bad).ok).toBe(false);
    }
  });

  it("reads at most the findings it will use", () => {
    const many = Array.from({ length: MAX_FINDINGS + 3 }, (_, i) => ({
      value: `v${i}`,
      source: HTTP,
    }));
    const parsed = parseFindings(many);
    expect(parsed.ok && parsed.findings).toHaveLength(MAX_FINDINGS);
  });
});

describe("buildBrief", () => {
  it("carries the gap, what is near it and what may be cited, and the schema of the answer", () => {
    const brief = buildBrief({
      store: "main",
      gapId: "gap-1",
      terms: ["port"],
      concept: "services/a",
      nearby: ["service-a"],
      allow: [{ kind: "http", host: "docs.example.com" }],
    });
    expect(brief).toEqual({
      store: "main",
      gapId: "gap-1",
      terms: ["port"],
      concept: "services/a",
      nearby: ["service-a"],
      allowedSources: [{ kind: "http", host: "docs.example.com" }],
      directive: RESEARCHER_DIRECTIVE,
      findingsSchema: FINDINGS_SCHEMA,
    });
  });
});

describe("sourceHost", () => {
  it("names the host of a web or git source, lowercase and without a port", () => {
    expect(sourceHost({ kind: "http", url: "https://Docs.Example.com:8443/x" })).toBe(
      "docs.example.com",
    );
    expect(sourceHost({ kind: "git", repo: "https://github.com/o/r.git", path: "README.md" })).toBe(
      "github.com",
    );
    expect(sourceHost({ kind: "git", repo: "git@gitlab.example:o/r", path: "a" })).toBe(
      "gitlab.example",
    );
  });

  it("has none for a file, an attested source or an address that does not parse", () => {
    expect(sourceHost({ kind: "file", path: "a" })).toBeUndefined();
    expect(sourceHost({ kind: "attested" })).toBeUndefined();
    expect(sourceHost({ kind: "http", url: "http://x.example" })).toBeUndefined();
    expect(sourceHost({ kind: "http", url: "https://user@x.example/" })).toBeUndefined();
  });
});

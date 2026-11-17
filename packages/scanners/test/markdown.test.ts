import { extract } from "@castellotti/core";
import { describe, expect, it } from "vitest";
import { DEFAULT_MARKDOWN_OPTIONS, markdownScanner, slugOf } from "../src/index.ts";

const text = (...lines: string[]) => `${lines.join("\n")}\n`;
const scan = (source: string, codeblocks?: string[]) =>
  markdownScanner.scan(source, codeblocks ? { codeblocks } : DEFAULT_MARKDOWN_OPTIONS);

const README = text(
  "# service-a",
  "",
  "A small service.",
  "",
  "## Install",
  "",
  "```bash",
  "npm install",
  "```",
  "",
  "## Configuration",
  "",
  "Set the port.",
  "",
  "### Ports",
  "",
  "The port is 8080.",
  "",
  "## Build",
  "",
  "```bash",
  "npm run build",
  "```",
  "",
  "```bash",
  "npm run build:all",
  "```",
);

describe("markdown scanner", () => {
  it("proposes a fact for each top-level section, and for code blocks under build-like headings", () => {
    const r = scan(README);
    expect(r.title).toBe("service-a");
    expect(r.facts.map((f) => f.id)).toEqual([
      "install",
      "install-code-0",
      "configuration",
      "build",
      "build-code-0",
      "build-code-1",
    ]);
    expect(r.facts[0]).toEqual({
      id: "install",
      at: { section: "Install" },
      extract: { kind: "md-section", heading: "Install", level: 2 },
    });
    expect(r.facts[4]).toEqual({
      id: "build-code-0",
      at: { codeblock: { section: "Build", index: 0 } },
      extract: { kind: "md-codeblock", heading: "Build", index: 0 },
    });
    expect(r.skipped).toEqual([]);
  });

  it("keeps sub-sections inside the section they belong to", () => {
    const r = scan(README);
    const config = r.facts.find((f) => f.id === "configuration");
    const value = extract(config?.extract ?? { kind: "whole" }, README, { allowRegex: false });
    expect(value).toMatchObject({ ok: true });
    expect(value.ok && value.value).toContain("### Ports");
    expect(r.facts.some((f) => f.id === "ports")).toBe(false);
  });

  it("reproduces what each fact extracts: every proposal can be extracted again", () => {
    for (const fact of scan(README).facts) {
      expect(extract(fact.extract, README, { allowRegex: false })).toMatchObject({ ok: true });
    }
  });

  it("takes the shallowest level as the top when there is no lone title", () => {
    const r = scan(text("## One", "", "a", "", "## Two", "", "b", "", "### Inner", "", "c"));
    expect(r.title).toBeUndefined();
    expect(r.facts.map((f) => f.id)).toEqual(["one", "two"]);
  });

  it("uses code block words that the store's author chose", () => {
    const r = scan(README, ["configuration"]);
    expect(r.facts.map((f) => f.id)).not.toContain("build-code-0");
    const none = scan(README, []);
    expect(none.facts.some((f) => f.id.includes("-code-"))).toBe(false);
  });

  it("matches a word that starts a word in the heading, in any case", () => {
    const r = scan(text("# t", "", "## Installation steps", "", "```", "make", "```"));
    expect(r.facts.map((f) => f.id)).toEqual(["installation-steps", "installation-steps-code-0"]);
    const no = scan(text("# t", "", "## Reinstalling", "", "```", "make", "```"));
    expect(no.facts.map((f) => f.id)).toEqual(["reinstalling"]);
  });

  it("gives two sections with one name no fact, because an extractor finds the first", () => {
    const r = scan(text("# t", "", "## Usage", "", "a", "", "## Usage", "", "b"));
    expect(r.facts.map((f) => f.id)).toEqual(["usage"]);
    expect(r.skipped).toEqual([expect.objectContaining({ what: "## Usage" })]);
  });

  it("makes no code block facts under a heading whose text is used at another level", () => {
    const r = scan(
      text(
        "# t",
        "",
        "## Usage",
        "",
        "u",
        "",
        "### Install",
        "",
        "```",
        "a",
        "```",
        "",
        "## Install",
        "",
        "```",
        "b",
        "```",
      ),
    );
    expect(r.facts.map((f) => f.id)).toEqual(["usage", "install"]);
    expect(r.skipped.some((x) => x.what.includes("code blocks under"))).toBe(true);
  });

  it("leaves out empty sections, sections with footnotes and empty code blocks", () => {
    const r = scan(
      text(
        "# t",
        "",
        "## Empty",
        "",
        "## Noted",
        "",
        "Text.[^1]",
        "",
        "[^1]: a note",
        "",
        "## Build",
        "",
        "```",
        "```",
      ),
    );
    expect(r.facts.map((f) => f.id)).toEqual(["build"]);
    expect(r.skipped.map((s) => s.reason)).toEqual([
      "the section is empty",
      "the section has footnotes, which a store reads as provenance",
      "it is empty",
    ]);
  });

  it("leaves out a section whose sub-headings would end it in a concept", () => {
    const r = scan(text("# One", "", "a", "", "## Two", "", "b", "", "# Three", "", "c"));
    // Two H1 headings: no lone title; top level 1; "One" holds a level 2 heading.
    expect(r.facts.map((f) => f.id)).toEqual(["three"]);
    expect(r.skipped[0]?.reason).toMatch(/level 2 heading/);
  });

  it("reports a document with no headings, or only a title", () => {
    expect(scan("just text\n")).toMatchObject({ facts: [], skipped: [{ what: "the document" }] });
    expect(scan("# Title\n\ntext\n")).toMatchObject({ title: "Title", facts: [] });
  });

  it("ignores headings inside fenced code", () => {
    const r = scan(text("# t", "", "## Real", "", "```md", "## Fake", "```"));
    expect(r.facts.map((f) => f.id)).toEqual(["real"]);
  });

  it("gives every fact an id the store accepts, and no two the same", () => {
    const r = scan(
      text("# t", "", "## ¿Qué?", "", "a", "", "## !!!", "", "b", "", "## ñ", "", "c"),
    );
    const ids = r.facts.map((f) => f.id);
    for (const id of ids) expect(id).toMatch(/^[a-z0-9-]+$/);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("slugOf", () => {
  it.each([
    ["Run Locally", "run-locally"],
    ["`npm` scripts", "npm-scripts"],
    ["Éclair & Crème", "eclair-creme"],
    ["!!!", "section"],
    ["", "section"],
  ])("%s → %s", (heading, slug) => {
    expect(slugOf(heading)).toBe(slug);
  });

  it("cuts a long heading at a hyphen", () => {
    const slug = slugOf(`${"word ".repeat(30)}end`);
    expect(slug.length).toBeLessThanOrEqual(60);
    expect(slug.endsWith("-")).toBe(false);
  });
});

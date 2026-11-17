import {
  codeBlocksIn,
  findSection,
  linesText,
  type MdBlocks,
  scanMarkdown,
  stripFootnotes,
} from "@castellotti/core";
import { describe, expect, it } from "vitest";
import { md } from "./helpers.ts";

const headings = (blocks: MdBlocks) => blocks.headings.map((h) => [h.level, h.text]);

describe("headings", () => {
  it("finds ATX headings at every level, trimmed, without closing sequences", () => {
    const blocks = scanMarkdown(
      md("# One", "## Two ##", "###   Three   ", "#### Four #####  ", "##### Five", "###### Six #"),
    );
    expect(headings(blocks)).toEqual([
      [1, "One"],
      [2, "Two"],
      [3, "Three"],
      [4, "Four"],
      [5, "Five"],
      [6, "Six"],
    ]);
  });

  it.each([
    ["no space after #", "#hashtag"],
    ["seven #", "####### Seven"],
    ["indented four spaces", "    # Code"],
    ["inside a block quote", "> # Quoted"],
  ])("does not treat %s as a heading", (_name, line) => {
    expect(scanMarkdown(md("text", "", line)).headings).toEqual([]);
  });

  it("keeps a trailing # that is part of the text", () => {
    expect(headings(scanMarkdown("# C#"))).toEqual([[1, "C#"]]);
  });

  it("allows an empty ATX heading", () => {
    expect(headings(scanMarkdown("##"))).toEqual([[2, ""]]);
  });

  it("finds setext headings, joining a multi-line paragraph", () => {
    const blocks = scanMarkdown(md("Title", "=====", "", "Sub", "title", "---", "body"));
    expect(headings(blocks)).toEqual([
      [1, "Title"],
      [2, "Sub title"],
    ]);
    expect(blocks.headings[1]).toMatchObject({ line: 3, bodyStart: 6 });
  });

  it.each([
    ["after a blank line (thematic break)", md("para", "", "---")],
    ["after a list item", md("- item", "---")],
    ["after a block quote", md("> quote", "---")],
    ["with spaces inside the underline", md("para", "- - -")],
    ["after a lazy list continuation", md("- item", "bar", "---")],
    ["after a lazy quote continuation", md("> quote", "bar", "===")],
    ["inside a list item after a blank line", md("- item", "", "  bar", "  ---")],
  ])("does not make a setext heading %s", (_name, text) => {
    expect(scanMarkdown(text).headings).toEqual([]);
  });

  it("ignores headings inside fenced code", () => {
    const blocks = scanMarkdown(md("```sh", "# not a heading", "```", "# Real"));
    expect(headings(blocks)).toEqual([[1, "Real"]]);
  });

  it("skips leading YAML frontmatter, so its closing line is not a setext underline", () => {
    const blocks = scanMarkdown(md("---", "title: x", "---", "", "# Body"));
    expect(blocks.start).toBe(3);
    expect(headings(blocks)).toEqual([[1, "Body"]]);
  });

  it("finds a paragraph and heading after a list ends", () => {
    expect(headings(scanMarkdown(md("- item", "", "Next", "----", "  # After")))).toEqual([
      [2, "Next"],
      [1, "After"],
    ]);
    expect(headings(scanMarkdown(md("- item", "", "  # in list")))).toEqual([]);
  });

  it("skips a leading byte order mark", () => {
    expect(headings(scanMarkdown("\uFEFF# Title"))).toEqual([[1, "Title"]]);
    expect(scanMarkdown("\uFEFF---\ntitle: x\n---\n# Body").start).toBe(3);
  });

  it("stays fast on adversarial heading and fence lines", () => {
    const started = performance.now();
    scanMarkdown(`# a${" ".repeat(200_000)}x`);
    scanMarkdown(`#${" ".repeat(100_000)}\u2028`);
    scanMarkdown(`${"`".repeat(200_000)}\u2028`);
    scanMarkdown(`## ${"# ".repeat(100_000)}x`);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("treats CRLF and CR as line ends", () => {
    expect(headings(scanMarkdown("# A\r\ntext\r# B\r\n"))).toEqual([
      [1, "A"],
      [1, "B"],
    ]);
  });
});

describe("sections", () => {
  const doc = md(
    "# Service",
    "intro",
    "## Run Locally",
    "run it",
    "### Details",
    "more",
    "## Deploy",
    "ship it",
    "## Run Locally",
    "second",
  );
  const blocks = scanMarkdown(doc);

  it("runs to the next heading of the same or higher level, including subsections", () => {
    const section = findSection(blocks, "Run Locally");
    expect(section && linesText(blocks, section)).toBe(md("run it", "### Details", "more"));
  });

  it("runs to the end of the document for the last heading", () => {
    const section = findSection(blocks, "Service");
    expect(section?.end).toBe(blocks.lines.length);
  });

  it("matches exactly after trimming; first match wins", () => {
    expect(findSection(blocks, "  Run Locally ")?.start).toBe(3);
    expect(findSection(blocks, "run locally")).toBeUndefined();
    expect(findSection(blocks, "Run")).toBeUndefined();
  });

  it("filters by level when given", () => {
    expect(findSection(blocks, "Details", 3)).toBeDefined();
    expect(findSection(blocks, "Details", 2)).toBeUndefined();
  });
});

describe("fenced code blocks", () => {
  it("finds backtick and tilde fences with their info strings", () => {
    const blocks = scanMarkdown(md("```bash", "npm start", "```", "~~~ yaml ", "a: 1", "~~~"));
    expect(blocks.codeBlocks).toEqual([
      { line: 0, end: 3, info: "bash", content: "npm start" },
      { line: 3, end: 6, info: "yaml", content: "a: 1" },
    ]);
  });

  it("closes only on a fence of the same character and at least the same length", () => {
    const blocks = scanMarkdown(md("````", "```", "~~~~", "`````", "after"));
    expect(blocks.codeBlocks).toEqual([{ line: 0, end: 4, info: "", content: "```\n~~~~" }]);
  });

  it("does not treat a closing fence with text after it as closing", () => {
    const blocks = scanMarkdown(md("```", "``` x", "```"));
    expect(blocks.codeBlocks[0]?.content).toBe("``` x");
  });

  it("runs an unclosed fence to the end of the document", () => {
    const blocks = scanMarkdown(md("# A", "```", "x", "# B"));
    expect(blocks.codeBlocks).toEqual([{ line: 1, end: 4, info: "", content: "x\n# B" }]);
    expect(headings(blocks)).toEqual([[1, "A"]]);
  });

  it("ends an unclosed fence in a list item where the item ends", () => {
    const blocks = scanMarkdown(
      md("- Install:", "", "  ```sh", "  npm i", "", "# After", "", "Body [^a]."),
    );
    expect(blocks.codeBlocks).toEqual([{ line: 2, end: 4, info: "sh", content: "npm i" }]);
    expect(headings(blocks)).toEqual([[1, "After"]]);
  });

  it("keeps blank and indented lines of an unclosed fence in a list item", () => {
    const blocks = scanMarkdown(md("1. Run:", "   ```", "   a", "", "     b", "c"));
    expect(blocks.codeBlocks[0]).toMatchObject({ end: 5, content: "a\n\n  b" });
  });

  it("lets a less-indented closing fence end the item and open a new fence", () => {
    const blocks = scanMarkdown(md("- x", "  ```", "  a", "```", "# Not a heading"));
    expect(blocks.codeBlocks.map((b) => b.content)).toEqual(["a", "# Not a heading"]);
  });

  it("does not open a backtick fence whose info string contains a backtick", () => {
    expect(scanMarkdown("``` a`b").codeBlocks).toEqual([]);
  });

  it("removes the fence's indentation from content (fences inside list items)", () => {
    const blocks = scanMarkdown(
      md("1. Install:", "    ```sh", "    npm i", "      -g x", "    ```"),
    );
    expect(blocks.codeBlocks[0]?.content).toBe("npm i\n  -g x");
  });

  it("finds fences in list items after a blank line", () => {
    const blocks = scanMarkdown(md("- Install:", "", "  ```sh", "  npm i", "  ```", "", "# After"));
    expect(blocks.codeBlocks[0]?.content).toBe("npm i");
    expect(headings(blocks)).toEqual([[1, "After"]]);
  });

  it.each([
    ["in indented code", md("    ```", "", "## Usage", "body")],
    ["in a paragraph continuation", md("para", "    ```", "", "## Usage", "body")],
  ])("does not open a fence indented four spaces %s", (_name, text) => {
    const blocks = scanMarkdown(text);
    expect(blocks.codeBlocks).toEqual([]);
    expect(headings(blocks)).toEqual([[2, "Usage"]]);
  });

  it("lists the blocks that open inside a section", () => {
    const blocks = scanMarkdown(
      md("# A", "```", "a0", "```", "## A.1", "```", "a1", "```", "# B", "```", "b0", "```"),
    );
    const section = findSection(blocks, "A");
    expect(section && codeBlocksIn(blocks, section).map((b) => b.content)).toEqual(["a0", "a1"]);
  });
});

describe("footnotes", () => {
  it("finds definitions with indented continuation lines", () => {
    const blocks = scanMarkdown(
      md("Text.[^a]", "", "[^a]: First", "    more", "", "    again", "after"),
    );
    expect(blocks.footnoteDefs).toEqual([{ label: "a", line: 2, end: 6 }]);
  });

  it("strips references and definitions, keeping code", () => {
    const text = md(
      "Taken from the README.[^readme] See `x[^y]` too [^b].",
      "",
      "```",
      "re = /[^a]/",
      "```",
      "",
      "[^readme]: service-a README",
      "[^b]: Other",
      "    continued",
    );
    expect(stripFootnotes(text)).toBe(
      md("Taken from the README. See `x[^y]` too.", "", "```", "re = /[^a]/", "```", ""),
    );
  });

  it("leaves text without footnotes unchanged", () => {
    const text = md("# A", "", "body [link](x) and ^caret", "");
    expect(stripFootnotes(text)).toBe(text);
  });

  it("keeps an unclosed backtick run as text and still strips later references", () => {
    expect(stripFootnotes("a ``b[^x] c")).toBe("a ``b c");
  });

  it("keeps indented code", () => {
    const text = md("text", "", "    x = arr[^1] here", "", "para [^1] end");
    expect(stripFootnotes(text)).toBe(md("text", "", "    x = arr[^1] here", "", "para end"));
  });

  it("stays fast on long lines of spaces and brackets", () => {
    const started = performance.now();
    stripFootnotes(`[^a] ${" ".repeat(500_000)}`);
    stripFootnotes(`x[^a]${"[^".repeat(250_000)}`);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

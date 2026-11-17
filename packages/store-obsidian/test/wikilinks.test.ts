import { describe, expect, it } from "vitest";
import { flattenWikilinks } from "../src/wikilinks.ts";

describe("flattenWikilinks", () => {
  it("shows the alias, else the note name", () => {
    expect(flattenWikilinks("See [[Runbook|the runbook]] and [[Service A]].")).toBe(
      "See the runbook and Service A.",
    );
  });

  it("drops the folder of a path and the anchor of a heading or block link", () => {
    expect(flattenWikilinks("[[Notes/Service A#Build]], [[Runbook#^abc]]")).toBe(
      "Service A, Runbook",
    );
  });

  it("reads an in-note link as its heading, and an embed as its name", () => {
    expect(flattenWikilinks("[[#Run Locally]] ![[diagram.png]]")).toBe("Run Locally diagram.png");
  });

  it("keeps an alias that holds a pipe-free anchor-like text", () => {
    expect(flattenWikilinks("[[A#B|C#D]]")).toBe("C#D");
  });

  it("leaves links in inline code and fenced code alone", () => {
    const text = "Use `[[Not a link]]` here.\n```md\n[[Also not]]\n```\nBut [[this one|is]].";
    expect(flattenWikilinks(text)).toBe(
      "Use `[[Not a link]]` here.\n```md\n[[Also not]]\n```\nBut is.",
    );
  });

  it("does not close a fence on a line that carries an info string", () => {
    const text = "````md\n```lang\n[[kept]]\n````\n[[gone]]";
    expect(flattenWikilinks(text)).toBe("````md\n```lang\n[[kept]]\n````\ngone");
  });

  it("leaves text without links, and broken links, as they are", () => {
    expect(flattenWikilinks("plain [text] and [[unclosed")).toBe("plain [text] and [[unclosed");
  });

  it("keeps the line endings", () => {
    expect(flattenWikilinks("[[A]]\r\n[[B|b]]\r\n")).toBe("A\r\nb\r\n");
  });
});

import { extract, scanMarkdown } from "@castellotti/core";
import { describe, expect, it } from "vitest";
import { htmlToText } from "../src/html.ts";

const OPTS = { allowRegex: false };

const PAGE = `<!doctype html>
<html>
<head><title>Service A</title><style>h2 { color: red }</style></head>
<body>
<nav><a href="/">Home</a></nav>
<h1>Service A</h1>
<p>Service A answers on   <b>port 8080</b>
   by default.</p>
<script>document.write("<h2>Injected</h2>")</script>
<h2 id="limits">Limits</h2>
<p>At most 100 requests per minute &amp; 10&nbsp;MB per request.</p>
<h2>Install</h2>
<pre><code class="language-bash">npm install service-a
service-a --port 8080
</code></pre>
</body>
</html>`;

describe("htmlToText", () => {
  it("turns headings into ATX headings and paragraphs into plain text", () => {
    expect(htmlToText(PAGE)).toBe(
      [
        "Home",
        "",
        "# Service A",
        "",
        "Service A answers on port 8080 by default.",
        "",
        "## Limits",
        "",
        "At most 100 requests per minute & 10 MB per request.",
        "",
        "## Install",
        "",
        "```bash",
        "npm install service-a",
        "service-a --port 8080",
        "```",
        "",
      ].join("\n"),
    );
  });

  it("lets the markdown extractors read sections and code blocks", () => {
    const text = htmlToText(PAGE);
    const section = extract({ kind: "md-section", heading: "Limits" }, text, OPTS);
    expect(section.ok && section.value.trim()).toBe(
      "At most 100 requests per minute & 10 MB per request.",
    );
    expect(extract({ kind: "md-codeblock", heading: "Install", index: 0 }, text, OPTS)).toEqual({
      ok: true,
      value: "npm install service-a\nservice-a --port 8080",
    });
  });

  it("drops scripts, styles, templates and the head", () => {
    const text = htmlToText(
      "<head><title>T</title></head><p>a</p><script>var x = '<p>b</p>'</script><style>p{}</style><template><p>c</p></template><noscript>d</noscript><p>e</p>",
    );
    expect(text).toBe("a\n\ne\n");
  });

  it("escapes text that would read as a heading, a fence or a setext underline", () => {
    const text = htmlToText("<p># Not a heading</p><p>```</p><p>Title</p><p>===</p><p>---</p>");
    expect(text).toBe("\\# Not a heading\n\n\\```\n\nTitle\n\n\\===\n\n\\---\n");
    expect(scanMarkdown(text).headings).toEqual([]);
    expect(scanMarkdown(text).codeBlocks).toEqual([]);
  });

  it("uses a fence longer than any backtick run in the code", () => {
    const text = htmlToText("<h2>Code</h2><pre>a ``` b\n````\n</pre><p>after</p>");
    expect(text).toBe("## Code\n\n`````\na ``` b\n````\n`````\n\nafter\n");
    expect(extract({ kind: "md-codeblock", heading: "Code", index: 0 }, text, OPTS)).toEqual({
      ok: true,
      value: "a ``` b\n````",
    });
  });

  it("keeps markup inside <pre> as text and preserves its whitespace", () => {
    expect(htmlToText("<pre>\n  a  <b>b</b>\n\tc &lt;d&gt;</pre>")).toBe(
      "```\n  a  b\n\tc <d>\n```\n",
    );
  });

  it("renders lists and tables line by line", () => {
    const text = htmlToText(
      "<ul><li>one</li><li>two<ul><li>two-a</li></ul></li></ul><ol start=3><li>three</li><li>four</li></ol>" +
        "<table><tr><th>Name</th><th>Port</th></tr><tr><td>service-a</td><td>8080</td></tr></table>",
    );
    expect(text).toBe(
      "- one\n- two\n  - two-a\n\n3. three\n4. four\n\nName | Port\nservice-a | 8080\n",
    );
  });

  it("numbers an ordered list from its start attribute, including 0", () => {
    expect(htmlToText('<ol start="0"><li>zero</li><li>one</li></ol>')).toBe("0. zero\n1. one\n");
    expect(htmlToText('<ol start="x"><li>a</li></ol>')).toBe("1. a\n");
  });

  it("does not let an unclosed heading swallow the page", () => {
    expect(htmlToText("<h2>Title<p>body</p>")).toContain("## Title");
  });

  it("returns an empty string for a page without text", () => {
    expect(htmlToText("<html><head><title>x</title></head><body> </body></html>")).toBe("");
  });
});

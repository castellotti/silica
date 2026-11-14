// HTML to markdown-shaped text. Headings become ATX headings and `<pre>` blocks become fenced code
// blocks, so the markdown extractors (`md-section`, `md-codeblock`) work on web pages; everything
// else becomes plain paragraphs, list items and table rows. Scripts, styles and other non-content
// elements are dropped. Text that would itself read as a heading or a fence is escaped.

import { Parser } from "htmlparser2";

/** Elements whose content is never text on the page. */
const SKIPPED = new Set([
  "head",
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "math",
  "iframe",
  "object",
  "canvas",
  "select",
  "button",
]);

/** Elements that start and end a block of text. */
const BLOCKS = new Set([
  "address",
  "article",
  "aside",
  "blockquote",
  "details",
  "dialog",
  "dd",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "header",
  "hgroup",
  "hr",
  "main",
  "nav",
  "p",
  "section",
  "summary",
  "table",
  "tbody",
  "thead",
  "tfoot",
  "caption",
]);

const HEADING = /^h([1-6])$/;
/** A text line the markdown scanner would read as structure: heading, fence, setext underline, footnote. */
const LOOKS_STRUCTURAL = /^(?:#{1,6}(?:[ \t]|$)|`{3}|~{3}|=+[ \t]*$|-+[ \t]*$|\[\^)/;

interface ListState {
  ordered: boolean;
  next: number;
}

export function htmlToText(html: string): string {
  const lines: string[] = [];
  let inline = "";
  let skip = 0;
  let heading = 0;
  let pre: { depth: number; text: string; info: string } | undefined;
  const lists: ListState[] = [];
  let itemPrefix = "";
  let cellOpen = false;

  const blank = () => {
    if (lines.length > 0 && lines.at(-1) !== "") lines.push("");
  };
  const endLine = () => {
    const text = inline.replace(/\s+/g, " ").trim();
    inline = "";
    if (text === "") return;
    const indent = "  ".repeat(Math.max(0, lists.length - 1));
    if (heading > 0) {
      blank();
      lines.push(`${"#".repeat(heading)} ${text}`);
      blank();
    } else if (itemPrefix !== "") {
      lines.push(`${indent}${itemPrefix}${text}`);
      itemPrefix = "";
    } else {
      lines.push(LOOKS_STRUCTURAL.test(text) ? `\\${text}` : text);
    }
  };
  /** Ends a block: the current line, then a blank line unless inside a list. */
  const endBlock = () => {
    endLine();
    if (lists.length === 0) blank();
  };
  const languageOf = (attribs: Record<string, string>) =>
    /(?:^|\s)lang(?:uage)?-([A-Za-z0-9_+.#-]+)/.exec(attribs.class ?? "")?.[1] ?? "";

  const parser = new Parser({
    onopentag(name, attribs) {
      if (skip > 0 || SKIPPED.has(name)) {
        skip++;
        return;
      }
      if (pre) {
        pre.depth += name === "pre" ? 1 : 0;
        if (name === "code" && pre.info === "") pre.info = languageOf(attribs);
        if (name === "br") pre.text += "\n";
        return;
      }
      const level = HEADING.exec(name)?.[1];
      if (level !== undefined) {
        endLine();
        heading = Number(level);
      } else if (name === "pre") {
        endLine();
        pre = { depth: 1, text: "", info: languageOf(attribs) };
      } else if (name === "ul" || name === "ol") {
        endBlock();
        const start = Number.parseInt(attribs.start ?? "", 10);
        lists.push({ ordered: name === "ol", next: Number.isInteger(start) ? start : 1 });
      } else if (name === "li") {
        endLine();
        const list = lists.at(-1);
        itemPrefix = list?.ordered ? `${list.next++}. ` : "- ";
      } else if (name === "tr") {
        endLine();
        cellOpen = false;
      } else if (name === "td" || name === "th") {
        if (cellOpen) inline += " | ";
        cellOpen = true;
      } else if (name === "br") {
        endLine();
      } else if (BLOCKS.has(name)) {
        endBlock();
      }
    },
    ontext(text) {
      if (skip > 0) return;
      if (pre) pre.text += text;
      else inline += text;
    },
    onclosetag(name) {
      if (skip > 0) {
        skip--;
        return;
      }
      if (pre) {
        if (name === "pre" && --pre.depth === 0) {
          const body = pre.text.replace(/^\r?\n/, "").replace(/\s+$/, "");
          // Loops, not spreads: a large block would exceed the argument limit.
          let longest = 0;
          for (const [run] of body.matchAll(/`+/g)) longest = Math.max(longest, run.length);
          const fence = "`".repeat(Math.max(3, longest + 1));
          blank();
          lines.push(`${fence}${pre.info}`);
          for (const line of body.split(/\r?\n/)) lines.push(line);
          lines.push(fence);
          blank();
          pre = undefined;
        }
        return;
      }
      if (HEADING.test(name)) {
        endLine();
        heading = 0;
      } else if (name === "ul" || name === "ol") {
        endLine();
        lists.pop();
        if (lists.length === 0) blank();
      } else if (name === "li" || name === "tr") {
        endLine();
      } else if (BLOCKS.has(name)) {
        endBlock();
      }
    },
  });
  parser.write(html);
  parser.end();
  endLine();
  while (lines.at(-1) === "") lines.pop();
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

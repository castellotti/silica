// Upstream proposals: a person's attested fact, proposed as a change to the source it is about (a
// section of a markdown file in another repository), so that once the change is merged the fact can
// be checked against that file instead of resting on the person's word. Pure: the caller fetches
// the file and hands the change to a writer. Silica writes none of the text: the caller gives it.

import { parseGitRepo } from "./allow.ts";
import type { AllowRule } from "./config.ts";
import { canonicalValue } from "./extract.ts";
import { sha256Hex } from "./hash.ts";
import {
  findSection,
  type MdBlocks,
  type MdCodeBlock,
  type MdHeading,
  scanMarkdown,
  splitLines,
} from "./markdown.ts";
import type { Attest, Fact } from "./model.ts";
import { fenced, inlineCode, slugOf } from "./repair.ts";
import { MAX_SUBMIT_VALUE } from "./submit.ts";

/** A change to one markdown section, with text the caller wrote. */
export type UpstreamEdit =
  | { kind: "append-section"; heading: string; level?: number; text: string }
  | { kind: "replace-section"; heading: string; level?: number; text: string };

/** Longest heading an edit may give. */
export const MAX_UPSTREAM_HEADING = 120;
/** Level of a section appended when the edit does not say. */
export const DEFAULT_APPEND_LEVEL = 2;

type Checked<T> = { ok: true; value: T } | { ok: false; detail: string };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Control characters (tab and line feed aside, in text), line separators and bidi controls. */
const CONTROL = /\p{Cc}/u;
const NOT_ONE_LINE = /[\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const badText = (text: string): boolean =>
  CONTROL.test(text.replace(/\r\n?|\n|\t/g, "")) || /[\u2028\u2029]/.test(text);
const badLine = (text: string): boolean => CONTROL.test(text) || NOT_ONE_LINE.test(text);

/** The edit, checked: a plain one-line heading, a level 1–6, and some text. */
export function validateUpstreamEdit(value: unknown): Checked<UpstreamEdit> {
  if (!isObject(value)) return { ok: false, detail: "The edit must be an object." };
  const unknown = Object.keys(value).find((k) => !["kind", "heading", "level", "text"].includes(k));
  if (unknown !== undefined)
    return { ok: false, detail: `The edit has an unknown field '${unknown}'.` };
  const { kind, heading, level, text } = value;
  if (kind !== "append-section" && kind !== "replace-section") {
    return { ok: false, detail: "The edit's kind must be append-section or replace-section." };
  }
  if (typeof heading !== "string") return { ok: false, detail: "The edit needs a heading." };
  const name = heading.trim();
  if (
    name === "" ||
    name.length > MAX_UPSTREAM_HEADING ||
    badLine(name) ||
    name.startsWith("#") ||
    name.endsWith("#")
  ) {
    return {
      ok: false,
      detail: `The heading must be one plain line of at most ${MAX_UPSTREAM_HEADING} characters, without '#' at either end.`,
    };
  }
  if (
    level !== undefined &&
    (typeof level !== "number" || !Number.isInteger(level) || level < 1 || level > 6)
  ) {
    return { ok: false, detail: "The level must be a whole number from 1 to 6." };
  }
  if (typeof text !== "string" || text.trim() === "") {
    return { ok: false, detail: "The edit needs the section's text." };
  }
  if (text.length > MAX_SUBMIT_VALUE) {
    return { ok: false, detail: `The text is longer than ${MAX_SUBMIT_VALUE} characters.` };
  }
  if (badText(text)) {
    return { ok: false, detail: "The text holds control characters." };
  }
  return {
    ok: true,
    value: { kind, heading: name, ...(level !== undefined ? { level } : {}), text },
  };
}

/** Why a file cannot be the target of an upstream edit, or undefined when it can. */
export function upstreamPathProblem(path: string): string | undefined {
  const segments = path.split("/");
  if (
    path.length === 0 ||
    path.length > 400 ||
    path.startsWith("/") ||
    path.includes("\\") ||
    badLine(path) ||
    segments.some((s) => s === "" || s === "." || s === "..")
  ) {
    return "The path must be relative to the repository, with no empty, '.' or '..' parts.";
  }
  if (!/\.md$/.test(path)) return "Only markdown files (.md) can be edited.";
  return undefined;
}

/**
 * Whether two git remotes name the same repository: the same host and path, whether over https or
 * ssh, and the same port when both use the same one of the two.
 */
export function sameGitRepo(a: string, b: string): boolean {
  const x = parseGitRepo(a);
  const y = parseGitRepo(b);
  return (
    x !== undefined &&
    y !== undefined &&
    x.host.toLowerCase() === y.host.toLowerCase() &&
    x.segments.join("/") === y.segments.join("/") &&
    (x.defaultPort !== y.defaultPort || (x.port ?? x.defaultPort) === (y.port ?? y.defaultPort))
  );
}

/** The allow rule that lets the git fetcher read the repository, and nothing else. */
export function upstreamAllowRule(repo: string): AllowRule | undefined {
  const r = parseGitRepo(repo);
  if (r === undefined) return undefined;
  return {
    kind: "git",
    host: r.port === undefined ? r.host : `${r.host}:${r.port}`,
    repo: r.segments.join("/"),
  };
}

export type EditedFile =
  | { ok: true; text: string; heading: string; level: number }
  | { ok: false; detail: string };

/** The section's own lines: from its heading to its first subsection or its end. */
function ownBody(blocks: MdBlocks, found: MdHeading): { start: number; end: number } {
  const range = findSection(blocks, found.text, found.level);
  const end = range?.end ?? blocks.lines.length;
  const sub = blocks.headings.find((h) => h.line > found.line && h.line < end);
  return { start: found.bodyStart, end: sub?.line ?? end };
}

const trimBlank = (lines: readonly string[]): string[] => {
  let a = 0;
  let b = lines.length;
  while (a < b && (lines[a] ?? "").trim() === "") a++;
  while (b > a && (lines[b - 1] ?? "").trim() === "") b--;
  return lines.slice(a, b);
};

const shape = (blocks: MdBlocks): string[] => blocks.headings.map((h) => `${h.level} ${h.text}`);

/** A line of the file and what ended it, so that lines the edit keeps keep their line ending. */
interface Line {
  text: string;
  eol: string;
}

function linesOf(text: string): Line[] {
  const parts = text.split(/(\r\n?|\n)/);
  const out: Line[] = [];
  for (let i = 0; i < parts.length; i += 2)
    out.push({ text: parts[i] ?? "", eol: parts[i + 1] ?? "" });
  return out;
}

/** A link reference or footnote definition (`[label]: …`), which any section of a file may use. */
const DEFINITION = /^ {0,3}\[[^\]]+\]:/;

/** Whether a line of the range, outside code blocks, is a definition. */
function hasDefinition(blocks: MdBlocks, start: number, end: number): boolean {
  // Code blocks come in order and do not overlap, so one pass over them skips each in turn.
  const code = blocks.codeBlocks;
  let next = 0;
  for (let i = start; i < end; i++) {
    while (next < code.length && (code[next] as MdCodeBlock).end <= i) next++;
    const block = code[next];
    if (block !== undefined && i >= block.line) i = block.end - 1;
    else if (DEFINITION.test(blocks.lines[i] ?? "")) return true;
  }
  return false;
}

/** Whether `<!--` opens a comment that the text never closes, hiding what follows it. */
const openComment = (text: string): boolean => text.lastIndexOf("<!--") > text.lastIndexOf("-->");

/**
 * The file with the edit applied. `append-section` adds a section at the end (refused when the file
 * already has a section of that name at that level); `replace-section` replaces the text under one
 * section's heading, up to its first subsection, which is kept. The result is scanned again: the
 * edit must leave every other heading as it was and the section must hold exactly the given text,
 * so text that would open a heading or an unclosed code block is refused.
 */
export function applyUpstreamEdit(original: string, edit: UpstreamEdit): EditedFile {
  const lines = linesOf(original);
  // New lines end as the file's first line does.
  const eol = lines.find((l) => l.eol !== "")?.eol ?? "\n";
  const blocks = scanMarkdown(original);
  const body = trimBlank(splitLines(edit.text));
  const bodyBlocks = scanMarkdown(body.join("\n"));
  if (openComment(edit.text) || hasDefinition(bodyBlocks, 0, bodyBlocks.lines.length)) {
    return {
      ok: false,
      detail:
        "The text may not open an HTML comment it does not close, or define a link or footnote: either can change what the file's other sections show.",
    };
  }
  const fresh = (text: string): Line => ({ text, eol: "" });
  let next: Line[];
  let level: number;
  let expected: string[];
  if (edit.kind === "append-section") {
    level = edit.level ?? DEFAULT_APPEND_LEVEL;
    if (blocks.headings.some((h) => h.text === edit.heading && h.level === level)) {
      return {
        ok: false,
        detail: `The file already has a section "${edit.heading}" at level ${level}; replace it instead.`,
      };
    }
    // Everything up to the last non-blank line, then the new section.
    if (openComment(original)) {
      return {
        ok: false,
        detail:
          "The file ends inside an HTML comment, so a section added at its end would not show.",
      };
    }
    const lastText = lastNonBlank(lines);
    next = [
      ...lines.slice(0, lastText + 1),
      ...(lastText >= 0 ? [fresh("")] : []),
      fresh(`${"#".repeat(level)} ${edit.heading}`),
      fresh(""),
      ...body.map(fresh),
      fresh(""),
    ];
    expected = [...shape(blocks), `${level} ${edit.heading}`];
  } else {
    const matching = blocks.headings.filter(
      (h) => h.text === edit.heading && (edit.level === undefined || h.level === edit.level),
    );
    if (matching.length === 0) {
      return {
        ok: false,
        detail: `The file has no section "${edit.heading}"${edit.level !== undefined ? ` at level ${edit.level}` : ""}.`,
      };
    }
    if (matching.length > 1) {
      return {
        ok: false,
        detail: `The file has ${matching.length} sections "${edit.heading}"${edit.level !== undefined ? ` at level ${edit.level}` : "; give the level"}, so which one to replace is unclear.`,
      };
    }
    const found = matching[0] as MdHeading;
    level = found.level;
    const own = ownBody(blocks, found);
    // The last section runs to the end of the file, where the definitions other sections use
    // usually are; replacing them would break those sections.
    if (hasDefinition(blocks, own.start, own.end)) {
      return {
        ok: false,
        detail: `The section "${edit.heading}" holds link or footnote definitions, which other sections may use, so it cannot be replaced; append a section instead, or edit the file by hand.`,
      };
    }
    const after = lines.slice(own.end);
    next = [
      ...lines.slice(0, own.start),
      fresh(""),
      ...body.map(fresh),
      ...(after.length > 0 && own.end < lines.length ? [fresh("")] : []),
      ...after,
    ];
    if (own.end >= lines.length && (lines.at(-1)?.text ?? "") === "") next.push(fresh(""));
    expected = shape(blocks);
  }
  const text = next
    .map((l, i) => (i < next.length - 1 ? l.text + (l.eol || eol) : l.text))
    .join("");
  const edited = scanMarkdown(text);
  const placed = edited.headings.find((h) => h.text === edit.heading && h.level === level);
  const sameHeadings = shape(edited).join("\n") === expected.join("\n");
  const placedBody = placed === undefined ? undefined : ownBody(edited, placed);
  const holds =
    placedBody !== undefined &&
    trimBlank(edited.lines.slice(placedBody.start, placedBody.end)).join("\n") === body.join("\n");
  if (!sameHeadings || !holds) {
    return {
      ok: false,
      detail:
        "The text would change the file's other sections (a heading, or a code block that does not close, inside it).",
    };
  }
  return { ok: true, text, heading: edit.heading, level };
}

function lastNonBlank(lines: readonly Line[]): number {
  for (let i = lines.length - 1; i >= 0; i--) if ((lines[i]?.text ?? "").trim() !== "") return i;
  return -1;
}

/** Where an upstream proposal goes, as the pull request names it. */
export interface UpstreamTarget {
  repo: string;
  path: string;
  /** The branch the proposal targets, when one was given or configured. */
  base?: string;
}

/**
 * The branch of an upstream proposal: `silica/upstream-<fact key>-<8 hex>`, hashed from the fact,
 * the repository, the branch it targets, the file and the edit, so the same proposal gives the
 * same branch and one into another branch a different one.
 */
export function upstreamBranch(key: string, target: UpstreamTarget, edit: UpstreamEdit): string {
  const repo = parseGitRepo(target.repo);
  const id =
    repo === undefined ? target.repo : `${repo.host.toLowerCase()}/${repo.segments.join("/")}`;
  const hash = sha256Hex(
    [key, id, target.base ?? "", target.path, canonicalValue(edit) ?? ""].join("\n"),
  ).slice(0, 8);
  return `silica/upstream-${slugOf(key)}-${hash}`;
}

/** The fact as a pull request names it: its concept's title, and its section when that differs. */
export function factLabel(fact: Pick<Fact, "title" | "at">): string {
  const section = "section" in fact.at ? fact.at.section : undefined;
  const label =
    section !== undefined && section !== fact.title ? `${fact.title}: ${section}` : fact.title;
  return label.replace(/\s+/g, " ").trim().slice(0, 100);
}

/**
 * The commit message and pull request of an upstream proposal: that it comes from a person's word
 * (who, only where the store credits people; when; where; their words), that the text was given by
 * the caller, and which store fact it is. Words and references are shown as code.
 */
export function upstreamText(input: {
  store: string;
  fact: Pick<Fact, "key" | "title" | "at">;
  attest: Attest;
  edit: { heading: string; level: number };
  mode: "derived" | "pinned";
  target: UpstreamTarget;
  credit: boolean;
}): { title: string; commitMessage: string; body: string } {
  const { attest, fact } = input;
  const day = (at: string) => at.slice(0, 10);
  const title = `Record: ${factLabel(fact)}`;
  const facts = [
    `- Store fact: ${inlineCode(fact.key)} in the store ${inlineCode(input.store)}`,
    input.credit
      ? `- Attested by: ${inlineCode(attest.by)}`
      : "- Attested by a person (the store does not name who)",
    `- Attested on ${day(attest.at)}, until ${day(attest.expires)}`,
    ...(attest.ref !== undefined ? [`- Said at: ${inlineCode(attest.ref)}`] : []),
  ];
  const words =
    attest.said === undefined ? [] : ["", "In their words:", "", ...fenced(attest.said)];
  const section = `${"#".repeat(input.edit.level)} ${input.edit.heading}`;
  return {
    title,
    commitMessage: [
      title,
      "",
      `What a person attested, for ${input.target.path} (section ${inlineCode(section)}).`,
      `From the knowledge store fact ${fact.key}; not checked against any source.`,
      "",
    ].join("\n"),
    body: [
      "This change records what a person told a Silica knowledge store, so that the store can check",
      "the fact against this file from now on instead of keeping it as their word.",
      "",
      ...facts,
      ...words,
      "",
      `The text of the section ${inlineCode(section)} was written by whoever proposed this change,`,
      "from the fact the person attested; Silica did not write it and did not check that it is",
      `true. Silica checked only that the section holds the fact's value (${input.mode}).`,
      "",
      "Read it before merging. Auto-merge was not requested.",
      "",
    ].join("\n"),
  };
}

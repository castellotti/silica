// Extractors: pure functions from fetched source text to the region a fact is checked against.
// No extractor uses line numbers.

import { codeBlocksIn, findSection, linesText, scanMarkdown } from "./markdown.ts";
import type { Extract } from "./model.ts";
import { isRegexFlags, MAX_REGEX_PATTERN } from "./validate/model.ts";

/** Largest source text any extractor accepts, in UTF-8 bytes. */
export const MAX_EXTRACT_INPUT = 10 * 1024 * 1024;
/** Largest source text the regex extractor accepts, in UTF-8 bytes. */
export const MAX_REGEX_INPUT = 1024 * 1024;

export type ExtractFailureCode =
  | "too-large" // input over the cap
  | "not-found" // heading, code block, pointer target, anchor or match missing
  | "invalid-input" // input could not be parsed (json-pointer)
  | "invalid-spec" // the extract spec itself is unusable (bad pointer, bad pattern)
  | "disabled"; // regex extractor not enabled by the store

export type ExtractResult =
  | { ok: true; value: string }
  | { ok: false; code: ExtractFailureCode; message: string };

export interface ExtractOptions {
  /**
   * The store's `sources.allowRegexExtractor`. The regex extractor fails unless this is true.
   * Core cannot time out a regular expression; only size caps bound it, so a pattern with
   * catastrophic backtracking can still block. Enable only for trusted patterns; the runtime
   * should run regex extraction where it can be stopped (a worker with a timeout).
   */
  allowRegex: boolean;
  /**
   * Parses YAML for `json-pointer` when the input is not JSON. Core has no YAML parser; the
   * runtime supplies one. It must return plain JSON data (timestamps as strings). Without it,
   * YAML input fails with `invalid-input`.
   */
  parseYaml?: (text: string) => unknown;
}

function fail(code: ExtractFailureCode, message: string): ExtractResult {
  return { ok: false, code, message };
}

/** UTF-8 length of a string without allocating; stops counting once over `limit`. */
function utf8LengthOver(text: string, limit: number): boolean {
  if (text.length > limit) return true; // every UTF-16 unit is at least one byte
  if (text.length * 3 <= limit) return false; // every UTF-16 unit is at most three bytes
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
    if (bytes > limit) return true;
  }
  return false;
}

/** Applies an extractor to fetched source text. Never throws. */
export function extract(spec: Extract, text: string, options: ExtractOptions): ExtractResult {
  if (utf8LengthOver(text, MAX_EXTRACT_INPUT)) {
    return fail("too-large", `source text is larger than ${MAX_EXTRACT_INPUT} bytes`);
  }
  try {
    return run(spec, text, options);
  } catch (e) {
    return fail("invalid-input", `extractor failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function run(spec: Extract, text: string, options: ExtractOptions): ExtractResult {
  switch (spec.kind) {
    case "whole":
      return { ok: true, value: text };
    case "md-section": {
      const blocks = scanMarkdown(text);
      const section = findSection(blocks, spec.heading, spec.level);
      if (!section) return fail("not-found", `no heading ${describeHeading(spec)}`);
      return { ok: true, value: linesText(blocks, section) };
    }
    case "md-codeblock": {
      const blocks = scanMarkdown(text);
      const section = findSection(blocks, spec.heading);
      if (!section) return fail("not-found", `no heading ${JSON.stringify(spec.heading)}`);
      const block = codeBlocksIn(blocks, section)[spec.index];
      if (!block) {
        return fail(
          "not-found",
          `no code block ${spec.index} under heading ${JSON.stringify(spec.heading)}`,
        );
      }
      return { ok: true, value: block.content };
    }
    case "json-pointer":
      return jsonPointer(spec.pointer, text, options);
    case "text-between": {
      if (spec.start === "" || spec.end === "") return fail("invalid-spec", "anchors are empty");
      const from = text.indexOf(spec.start);
      if (from === -1) return fail("not-found", "start anchor not found");
      const begin = from + spec.start.length;
      const to = text.indexOf(spec.end, begin);
      if (to === -1) return fail("not-found", "end anchor not found after the start anchor");
      return { ok: true, value: text.slice(begin, to) };
    }
    case "regex":
      return regex(spec, text, options);
  }
}

function describeHeading(spec: { heading: string; level?: number }): string {
  const name = JSON.stringify(spec.heading);
  return spec.level === undefined ? name : `${name} at level ${spec.level}`;
}

function regex(
  spec: Extract & { kind: "regex" },
  text: string,
  options: ExtractOptions,
): ExtractResult {
  if (!options.allowRegex) {
    return fail("disabled", "the regex extractor is not enabled in the store config");
  }
  if (spec.pattern.length > MAX_REGEX_PATTERN) {
    return fail("invalid-spec", `pattern is longer than ${MAX_REGEX_PATTERN} characters`);
  }
  const flags = spec.flags ?? "";
  if (!isRegexFlags(flags)) {
    return fail("invalid-spec", "flags may contain only i, m, s, u, each at most once");
  }
  if (utf8LengthOver(text, MAX_REGEX_INPUT)) {
    return fail("too-large", `source text is larger than ${MAX_REGEX_INPUT} bytes`);
  }
  let re: RegExp;
  try {
    re = new RegExp(spec.pattern, flags);
  } catch {
    return fail("invalid-spec", "pattern is not a valid regular expression");
  }
  // Number of capture groups: an empty alternative always matches the empty string.
  const groups = (new RegExp(`${spec.pattern}|`, flags).exec("")?.length ?? 1) - 1;
  const group = spec.group ?? (groups > 0 ? 1 : 0);
  if (group > groups) return fail("invalid-spec", `pattern has no capture group ${group}`);
  const match = re.exec(text);
  if (!match) return fail("not-found", "pattern did not match");
  const value = match[group];
  if (value === undefined) return fail("not-found", `capture group ${group} did not participate`);
  return { ok: true, value };
}

// --- json-pointer -------------------------------------------------------------------------------

function parseDocument(text: string, options: ExtractOptions): ExtractResult | { data: unknown } {
  try {
    return { data: JSON.parse(text) };
  } catch {
    if (!options.parseYaml) return fail("invalid-input", "input is not JSON and no YAML parser");
    try {
      return { data: options.parseYaml(text) };
    } catch {
      return fail("invalid-input", "input is neither JSON nor YAML");
    }
  }
}

/** Splits an RFC 6901 pointer into reference tokens, or undefined if it is malformed. */
export function parseJsonPointer(pointer: string): string[] | undefined {
  if (pointer === "") return [];
  if (!pointer.startsWith("/") || /~(?![01])/.test(pointer)) return undefined;
  return pointer
    .slice(1)
    .split("/")
    .map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"));
}

const ARRAY_INDEX = /^(?:0|[1-9][0-9]*)$/;

function jsonPointer(pointer: string, text: string, options: ExtractOptions): ExtractResult {
  const tokens = parseJsonPointer(pointer);
  if (!tokens) return fail("invalid-spec", "pointer is not a valid JSON pointer (RFC 6901)");
  const parsed = parseDocument(text, options);
  if (!("data" in parsed)) return parsed;
  let node = parsed.data;
  for (const token of tokens) {
    if (Array.isArray(node)) {
      if (!ARRAY_INDEX.test(token) || Number(token) >= node.length) {
        return fail("not-found", `pointer ${JSON.stringify(pointer)} not found`);
      }
      node = node[Number(token)];
    } else if (isPlainObject(node) && Object.hasOwn(node, token)) {
      node = node[token];
    } else {
      return fail("not-found", `pointer ${JSON.stringify(pointer)} not found`);
    }
  }
  const value = canonicalValue(node);
  if (value === undefined) return fail("invalid-input", "pointer target is not plain JSON data");
  return { ok: true, value };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Canonical text of a JSON value: a string is itself; `null`, booleans and finite numbers are
 * their JSON text; arrays and objects are JSON with object keys sorted by UTF-16 code units (all
 * keys, including integer-like ones) and two-space indentation. Returns undefined for anything
 * that is not plain JSON data (Date, Map, NaN, undefined, cycles…).
 */
export function canonicalValue(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  return canonicalJson(value, new Set(), "");
}

function canonicalJson(value: unknown, seen: Set<object>, indent: string): string | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : undefined;
  if (typeof value !== "object" || seen.has(value)) return undefined;
  // Built by hand: Object.fromEntries + JSON.stringify would put integer-like keys first.
  let items: [string, unknown][];
  let open: string;
  let close: string;
  if (Array.isArray(value)) {
    items = Array.from(value, (v): [string, unknown] => ["", v]);
    [open, close] = ["[", "]"];
  } else if (isPlainObject(value)) {
    items = Object.keys(value)
      .sort()
      .map((k) => [`${JSON.stringify(k)}: `, value[k]]);
    [open, close] = ["{", "}"];
  } else {
    return undefined;
  }
  if (items.length === 0) return open + close;
  seen.add(value);
  const inner = `${indent}  `;
  const parts: string[] = [];
  for (const [prefix, v] of items) {
    const text = canonicalJson(v, seen, inner);
    if (text === undefined) break;
    parts.push(inner + prefix + text);
  }
  seen.delete(value);
  if (parts.length !== items.length) return undefined;
  return `${open}\n${parts.join(",\n")}\n${indent}${close}`;
}

// Surgical edits of a YAML frontmatter block. The block is parsed with the `yaml` document API
// only to find where things are; every change is a replacement or insertion at those positions,
// so comments, key order, quoting, unknown keys and everything not touched stay byte for byte.
// Only the pair or item being changed is written fresh, in the style Silica's own files use.

import {
  Document,
  isMap,
  isScalar,
  isSeq,
  type Node,
  Pair,
  parseDocument,
  Scalar,
  YAMLMap,
  YAMLSeq,
} from "yaml";
import { columnOf, indentRest, lineEnd, type Splice } from "./edit.ts";

type Path = readonly string[];

/** Keys whose value is written as a one-line flow collection, like `at: { section: Run }`. */
const FLOW_KEYS = new Set(["at", "extract", "pin", "attest", "generated"]);

/** Whether the collection at `path` (from the frontmatter root) is written in flow style. */
function isFlow(path: Path): boolean {
  const last = path.at(-1);
  if (last !== undefined && FLOW_KEYS.has(last)) return true;
  // x-silica.sources.<id>: one recipe per line.
  if (path[0] === "x-silica" && path[1] === "sources" && path.length === 3) return true;
  // verified: block list of flow mappings.
  return path[0] === "verified" && path.length === 2;
}

/**
 * Whether the string at `path` is written in double quotes: timestamps and hashes must stay
 * strings, and a `by` holding a colon (`process:silica/1.0.0`) reads better quoted.
 */
function isQuoted(path: Path, value: string): boolean {
  if (path.includes("pin") || path.includes("attest")) return true;
  if (path[0] !== "generated" && path[0] !== "verified") return false;
  return path.at(-1) === "at" || value.includes(":");
}

function toNode(value: unknown, path: Path, inFlow: boolean): Node {
  if (Array.isArray(value)) {
    const seq = new YAMLSeq();
    seq.flow = inFlow || isFlow(path);
    for (const item of value) seq.items.push(toNode(item, [...path, "[]"], seq.flow));
    return seq;
  }
  if (value !== null && typeof value === "object") {
    const map = new YAMLMap();
    map.flow = inFlow || isFlow(path);
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      map.items.push(new Pair(new Scalar(key), toNode(item, [...path, key], map.flow)));
    }
    return map;
  }
  const scalar = new Scalar(value);
  if (typeof value === "string" && isQuoted(path, value)) scalar.type = "QUOTE_DOUBLE";
  return scalar;
}

/** YAML text of a value as Silica writes it; several lines for a block collection. */
export function renderYaml(value: unknown, path: Path, flow = false): string {
  const doc = new Document(null);
  doc.contents = toNode(value, path, flow);
  return doc.toString({ lineWidth: 0, indent: 2 }).replace(/\n$/, "");
}

function renderPair(key: string, value: unknown, path: Path): string {
  const doc = new Document(null);
  const map = new YAMLMap();
  map.items.push(new Pair(new Scalar(key), toNode(value, path, false)));
  doc.contents = map;
  return doc.toString({ lineWidth: 0, indent: 2 }).replace(/\n$/, "");
}

/** `{ a: { b: value } }` for path `[a, b]`. */
function nest(path: Path, value: unknown): unknown {
  return path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), value);
}

function findPair(map: YAMLMap, key: string): Pair | undefined {
  return map.items.find((p) => isScalar(p.key) && String(p.key.value) === key);
}

/** A position right after a node's last character, not after the line ending that follows it. */
function trimEnd(text: string, pos: number): number {
  let i = pos;
  while (i > 0 && (text[i - 1] === "\n" || text[i - 1] === "\r")) i--;
  return i;
}

function rangeOf(node: unknown): [number, number, number] | undefined {
  const range = (node as { range?: [number, number, number] | null } | null)?.range;
  return range ?? undefined;
}

export class FrontmatterEditor {
  readonly splices: Splice[] = [];
  readonly #fm: string;
  readonly #base: number;
  readonly #nl: string;
  readonly #doc: ReturnType<typeof parseDocument>;

  /** `fm` is the text between the two `---` lines; `base` its offset in the file. */
  constructor(fm: string, base: number, nl: string) {
    this.#fm = fm;
    this.#base = base;
    this.#nl = nl;
    this.#doc = parseDocument(fm, { prettyErrors: false, uniqueKeys: true });
    const first = this.#doc.errors[0];
    if (first)
      throw new Error(`the frontmatter is not valid YAML: ${first.message.split("\n")[0]}`);
  }

  /** The value at `path` as plain data, or undefined. */
  get(path: Path): unknown {
    const node = this.#doc.getIn(path, true);
    return node === undefined ? undefined : (node as Node | null)?.toJSON?.();
  }

  has(path: Path): boolean {
    return this.#doc.hasIn(path);
  }

  /** Sets the value at `path`: replaces the pair if it exists, otherwise adds it (and parents). */
  set(path: Path, value: unknown): void {
    const root = this.#doc.contents;
    if (root === null || (isScalar(root) && root.value === null)) {
      const head = path[0] as string;
      const text = renderPair(head, nest(path.slice(1), value), [head]);
      this.#add({ at: 0, text: text + this.#nl });
      return;
    }
    if (!isMap(root)) throw new Error("the frontmatter must be a mapping");
    let map: YAMLMap = root;
    let depth = 0;
    while (depth < path.length - 1) {
      const pair = findPair(map, path[depth] as string);
      if (!pair) break;
      // A key with no value (`x-silica:`) is filled in like a missing one.
      if (pair.value === null || (isScalar(pair.value) && pair.value.value === null)) break;
      if (!isMap(pair.value)) {
        throw new Error(`frontmatter '${path.slice(0, depth + 1).join(".")}' is not a mapping`);
      }
      map = pair.value;
      depth++;
    }
    const prefix = path.slice(0, depth);
    const key = path[depth] as string;
    const inner = nest(path.slice(depth + 1), value);
    const pair = findPair(map, key);
    if (map.flow) {
      const merged = { ...(map.toJSON() as Record<string, unknown>), [key]: inner };
      this.#replaceNode(map, merged, prefix);
    } else if (pair) {
      this.#replacePair(pair, key, inner, prefix);
    } else {
      this.#insertPair(map, key, inner, prefix);
    }
  }

  /** Adds an item to the sequence at `path`, creating it when it does not exist. */
  append(path: Path, item: unknown): void {
    const node = this.#doc.getIn(path, true);
    if (node === undefined) {
      this.set(path, [item]);
      return;
    }
    if (!isSeq(node)) throw new Error(`frontmatter '${path.join(".")}' is not a list`);
    if (node.flow || node.items.length === 0) {
      this.#replaceNode(node, [...(node.toJSON() as unknown[]), item], path);
      return;
    }
    const last = rangeOf(node.items.at(-1));
    const first = rangeOf(node);
    if (!last || !first) throw new Error("internal error: a list item has no position");
    const eol = lineEnd(this.#fm, trimEnd(this.#fm, last[1]));
    const dash = columnOf(this.#fm, first[0]);
    const body = indentRest(renderYaml(item, [...path, "[]"]), dash + 2, this.#nl);
    this.#add({ at: eol, text: `${this.#nl}${" ".repeat(dash)}- ${body}` });
  }

  /**
   * Sets `key` in the mapping that is item `index` of the sequence at `path`: replaces the pair or
   * adds it. A flow-style item is written again as a whole.
   */
  setInItem(path: Path, index: number, key: string, value: unknown): void {
    const seq = this.#doc.getIn(path, true);
    if (!isSeq(seq)) throw new Error(`frontmatter '${path.join(".")}' is not a list`);
    const item = seq.items[index];
    if (!isMap(item)) throw new Error(`item ${index} of '${path.join(".")}' is not a mapping`);
    const itemPath = [...path, "[]"];
    if (item.flow) {
      this.replaceItem(path, index, {
        ...(item.toJSON() as Record<string, unknown>),
        [key]: value,
      });
      return;
    }
    const pair = findPair(item, key);
    if (pair) this.#replacePair(pair, key, value, itemPath);
    else this.#insertPair(item, key, value, itemPath);
  }

  /** Replaces item `index` of the sequence at `path`. */
  replaceItem(path: Path, index: number, item: unknown): void {
    const node = this.#doc.getIn(path, true);
    if (!isSeq(node)) throw new Error(`frontmatter '${path.join(".")}' is not a list`);
    if (node.flow) {
      const items = [...(node.toJSON() as unknown[])];
      items[index] = item;
      this.#replaceNode(node, items, path);
      return;
    }
    const range = rangeOf(node.items[index]);
    if (!range) throw new Error("internal error: a list item has no position");
    const col = columnOf(this.#fm, range[0]);
    const text = indentRest(renderYaml(item, [...path, "[]"]), col, this.#nl);
    this.#add({ at: range[0], end: trimEnd(this.#fm, range[1]), text });
  }

  #replaceNode(node: unknown, value: unknown, path: Path): void {
    const range = rangeOf(node);
    if (!range) throw new Error("internal error: a node has no position");
    const col = columnOf(this.#fm, range[0]);
    // A collection written inline stays inline: a block list cannot follow `key: `.
    const flow = (node as { flow?: boolean }).flow === true;
    const text = indentRest(renderYaml(value, path, flow), col, this.#nl);
    this.#add({ at: range[0], end: trimEnd(this.#fm, range[1]), text });
  }

  #replacePair(pair: Pair, key: string, value: unknown, prefix: Path): void {
    const start = rangeOf(pair.key)?.[0];
    const end = rangeOf(pair.value)?.[1] ?? rangeOf(pair.key)?.[1];
    if (start === undefined || end === undefined) {
      throw new Error("internal error: a pair has no position");
    }
    const col = columnOf(this.#fm, start);
    const text = indentRest(renderPair(key, value, [...prefix, key]), col, this.#nl);
    this.#add({ at: start, end: trimEnd(this.#fm, end), text });
  }

  #insertPair(map: YAMLMap, key: string, value: unknown, prefix: Path): void {
    const last = map.items.at(-1);
    const first = rangeOf(map.items[0]?.key);
    if (!last || !first) throw new Error("internal error: an empty mapping");
    const end = rangeOf(last.value)?.[1] ?? rangeOf(last.key)?.[1] ?? 0;
    const eol = lineEnd(this.#fm, trimEnd(this.#fm, end));
    const col = columnOf(this.#fm, first[0]);
    const text = indentRest(renderPair(key, value, [...prefix, key]), col, this.#nl);
    this.#add({ at: eol, text: `${this.#nl}${" ".repeat(col)}${text}` });
  }

  #add(s: { at: number; end?: number; text: string }): void {
    this.splices.push({
      start: this.#base + s.at,
      end: this.#base + (s.end ?? s.at),
      text: s.text,
    });
  }
}

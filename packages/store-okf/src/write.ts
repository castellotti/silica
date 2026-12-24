// Turning a change set into the new text of a concept file (and of `log.md`). Edits are made at
// positions in the original text; see frontmatter.ts and body.ts. The result is checked by reading
// it back before it is handed out: a change that would produce a file Silica reads differently
// from what was asked for is an error, never a file.

import {
  type ChangeSet,
  canonicalValue,
  claimedText,
  conceptIdProblem,
  type Fact,
  type FactSpec,
  isDatetime,
  isFactId,
  isPlainObject,
  type Locus,
  PLACEHOLDER,
  type SourceRecipe,
  type StoreConfig,
  scanMarkdown,
  validateFactSpec,
  validateSourceRecipe,
} from "@castellotti/core";
import { bodyEdits } from "./body.ts";
import { parseConcept } from "./concept.ts";
import { applySplices, lineStarts, newlineOf, type Splice } from "./edit.ts";
import { FrontmatterEditor, renderYaml } from "./frontmatter.ts";
import { IssueList } from "./issues.ts";
import { resolveLocus } from "./locus.ts";
import { parseYaml } from "./yaml.ts";

/** A change that cannot be written; the message says why. */
export class ChangeError extends Error {}

/** The keys of a fact entry Silica manages, in the order they are written. */
const SPEC_KEYS = ["at", "source", "mode", "extract", "pin", "attest"] as const;

function same(a: unknown, b: unknown): boolean {
  return canonicalValue(a) === canonicalValue(b);
}

function need(ok: boolean, message: string): void {
  if (!ok) throw new ChangeError(message);
}

/** The new text of a concept's file after the change, or undefined when nothing would change. */
export function applyChangeToConcept(
  change: ChangeSet,
  previous: string | null,
  config: StoreConfig,
): string | undefined {
  need(typeof change.concept === "string", "the change names no concept");
  const problem = conceptIdProblem(change.concept);
  need(problem === undefined, `concept id ${problem}`);
  need(isPlainObject(change.fact), "the change holds no fact entry");
  need(typeof change.value === "string", "the change holds no value");
  need(isFactId(change.fact.id), `fact id '${change.fact.id}' is not valid`);
  const spec = validateFactSpec(change.fact);
  need(spec.ok, `the fact entry is not valid: ${spec.ok ? "" : spec.errors[0]?.message}`);
  if (change.stamp !== undefined) {
    need(isDatetime(change.stamp.at), "stamp.at must be an ISO 8601 datetime with a UTC offset");
  }
  if (change.source !== undefined) {
    const recipe = validateSourceRecipe(change.source.recipe);
    need(
      recipe.ok,
      `the source recipe is not valid: ${recipe.ok ? "" : recipe.errors[0]?.message}`,
    );
  }
  if (change.op === "create-concept") {
    need(previous === null, `concept '${change.concept}' already exists`);
    need(change.newConcept !== undefined, "create-concept needs newConcept");
  } else {
    need(previous !== null, `concept '${change.concept}' does not exist`);
  }
  const file = `${change.concept}.md`;
  const base = previous ?? template(change);
  const bom = base.startsWith("﻿");
  const text = bom ? base.slice(1) : base;
  const next = write(change, text, file);
  const out = bom ? `﻿${next}` : next;
  if (previous !== null && out === previous) return undefined;
  check(change, previous, out, file, config);
  return out;
}

function template(change: ChangeSet): string {
  const c = change.newConcept as NonNullable<ChangeSet["newConcept"]>;
  const fm = renderYaml(
    {
      type: c.type,
      title: c.title,
      ...(c.description !== undefined ? { description: c.description } : {}),
      ...(c.tags !== undefined && c.tags.length > 0 ? { tags: c.tags } : {}),
    },
    [],
  );
  return `---\n${fm}\n---\n\n# ${c.title}\n`;
}

function write(change: ChangeSet, text: string, file: string): string {
  const nl = newlineOf(text);
  const blocks = scanMarkdown(text);
  need(blocks.start > 0, `${file} has no frontmatter block`);
  const starts = lineStarts(text);
  const fmStart = starts[1] as number;
  const fmEnd = starts[blocks.start - 1] as number;
  const fmText = text.slice(fmStart, fmEnd);
  const parsed = parseYaml(fmText);
  need(parsed.ok, `${file}: the frontmatter is not valid YAML`);
  const fm = (parsed as { ok: true; value: unknown }).value;
  const json = isPlainObject(fm) ? fm : {};
  need(fm === null || isPlainObject(fm), `${file}: the frontmatter must be a mapping`);
  const editor = new FrontmatterEditor(fmText, fmStart, nl);

  const spec = change.fact;
  const xs = isPlainObject(json["x-silica"]) ? json["x-silica"] : undefined;
  const facts = Array.isArray(xs?.facts) ? (xs.facts as unknown[]) : [];
  const index = facts.findIndex((f) => isPlainObject(f) && f.id === spec.id);
  if (change.op === "update-fact") need(index !== -1, `no fact '${spec.id}' in ${file}`);
  else need(index === -1, `fact '${spec.id}' already exists in ${file}`);
  unsetProblem(change);

  const entry = { id: spec.id, ...pick(spec) };
  const recipe = change.source?.recipe;
  const recipes = isPlainObject(xs?.sources) ? xs.sources : undefined;

  // x-silica: the recipe, then the fact entry.
  if (xs === undefined) {
    editor.set(["x-silica"], {
      v: 1,
      ...(recipe !== undefined && change.source ? { sources: { [change.source.id]: recipe } } : {}),
      facts: [entry],
    });
  } else {
    if (recipe !== undefined && change.source) {
      const known = recipes?.[change.source.id];
      if (known === undefined) {
        if (recipes === undefined)
          editor.set(["x-silica", "sources"], { [change.source.id]: recipe });
        else editor.set(["x-silica", "sources", change.source.id], recipe);
      } else {
        need(same(known, recipe), `source '${change.source.id}' already has a different recipe`);
      }
    }
    if (xs.facts === undefined) editor.set(["x-silica", "facts"], [entry]);
    else if (index === -1) editor.append(["x-silica", "facts"], entry);
    else updateEntry(editor, facts[index] as Record<string, unknown>, index, spec, change.unset);
  }
  if (change.source) mergeSource(editor, json, change.source);
  if (change.stamp !== undefined) stamp(editor, json, change.stamp);

  // The locus.
  const at = spec.at;
  const current = resolveLocus(at, blocks, json);
  const holds =
    current.state === "present" && claimedText(current.value ?? "") === claimedText(change.value);
  const body: Splice[] = [];
  if (!holds && "field" in at) editor.set([at.field], fieldValue(change.value, json[at.field]));
  else if (!holds || (change.cite === true && !("field" in at))) {
    const source = change.source ? sourceRef(change.source) : undefined;
    body.push(
      ...bodyEdits(text, {
        at,
        value: change.value,
        source,
        cite: change.cite === true,
        uncite: change.uncite,
      }),
    );
  }
  return applySplices(text, [...editor.splices, ...body]);
}

function sourceRef(s: NonNullable<ChangeSet["source"]>) {
  return { id: s.id, resource: s.resource, ...(s.title !== undefined ? { title: s.title } : {}) };
}

/** The managed keys of a fact entry that are set. */
function pick(spec: FactSpec): Partial<Record<(typeof SPEC_KEYS)[number], unknown>> {
  const out: Partial<Record<(typeof SPEC_KEYS)[number], unknown>> = {};
  for (const key of SPEC_KEYS) if (spec[key] !== undefined) out[key] = spec[key];
  return out;
}

/** A change may remove only managed keys of a fact it updates, and none it also sets. */
export function unsetProblem(change: ChangeSet): void {
  if (change.unset === undefined) return;
  need(change.op === "update-fact", "only an updated fact can have keys removed");
  for (const key of change.unset) {
    need(["extract", "pin", "attest"].includes(key), `'${key}' cannot be removed from a fact`);
    need(change.fact[key] === undefined, `the change both sets and removes '${key}'`);
  }
}

/**
 * Sets the managed keys that differ; keys the change does not name, and unknown keys, stay. Keys
 * to remove make the entry written again as a whole, without them.
 */
function updateEntry(
  editor: FrontmatterEditor,
  existing: Record<string, unknown>,
  index: number,
  spec: FactSpec,
  unset: readonly string[] = [],
): void {
  if (unset.some((key) => existing[key] !== undefined)) {
    const kept = Object.fromEntries(Object.entries(existing).filter(([k]) => !unset.includes(k)));
    editor.replaceItem(["x-silica", "facts"], index, { ...kept, ...pick(spec) });
    return;
  }
  for (const [key, value] of Object.entries(pick(spec))) {
    if (!same(existing[key], value)) editor.setInItem(["x-silica", "facts"], index, key, value);
  }
}

/** OKF `sources[]` is merge-only: an entry is added, never changed or removed. */
function mergeSource(
  editor: FrontmatterEditor,
  json: Record<string, unknown>,
  source: NonNullable<ChangeSet["source"]>,
): void {
  const list = json.sources;
  need(list === undefined || Array.isArray(list), "'sources' is not a list");
  const found = (list as unknown[] | undefined)?.find(
    (s) => isPlainObject(s) && s.id === source.id,
  );
  if (found !== undefined) {
    need(
      isPlainObject(found) && found.resource === source.resource,
      `source '${source.id}' already names a different resource`,
    );
    return;
  }
  editor.append(["sources"], sourceRef(source));
}

function stamp(
  editor: FrontmatterEditor,
  json: Record<string, unknown>,
  s: NonNullable<ChangeSet["stamp"]>,
): void {
  if (s.generated) editor.set(["generated"], { by: s.by, at: s.at });
  if (!s.verified) return;
  const entry = { by: s.by.startsWith("process:") ? s.by : `process:${s.by}`, at: s.at };
  const list = json.verified;
  if (list === undefined) {
    editor.set(["verified"], [entry]);
    return;
  }
  const items = isPlainObject(list) ? [list] : Array.isArray(list) ? list : undefined;
  need(items !== undefined, "'verified' is not a list");
  const own = (items as unknown[]).findLastIndex(
    (v) =>
      isPlainObject(v) &&
      typeof v.by === "string" &&
      (v.by === entry.by || v.by === "process:silica" || v.by.startsWith("process:silica/")),
  );
  if (isPlainObject(list)) {
    // A bare mapping is a one-element list (OKF 5.2): write it as a list with the entry replaced.
    editor.set(["verified"], own === 0 ? [entry] : [list, entry]);
  } else if (own === -1) editor.append(["verified"], entry);
  else editor.replaceItem(["verified"], own, entry);
}

/**
 * The value to write to a frontmatter field. Numbers, booleans and collections are written as
 * such when the field holds one (or is new) and the text is their canonical form; a string stays
 * a string.
 */
export function fieldValue(value: string, existing: unknown): unknown {
  if (typeof existing === "string") return value;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed !== null && canonicalValue(parsed) === value) return parsed;
  } catch {
    // Not JSON: a string.
  }
  return value;
}

/** Reads the written file back: it must be valid and say what the change asked for. */
function check(
  change: ChangeSet,
  previous: string | null,
  next: string,
  file: string,
  config: StoreConfig,
): void {
  const before = new IssueList();
  if (previous !== null) parseConcept(change.concept, file, previous, config, before);
  const after = new IssueList();
  const concept = parseConcept(change.concept, file, next, config, after);
  const known = new Set(before.issues.map((i) => `${i.rule} ${i.path ?? ""} ${i.message}`));
  const added = after.issues.filter(
    (i) => i.severity === "error" && !known.has(`${i.rule} ${i.path ?? ""} ${i.message}`),
  );
  need(added.length === 0, `the change would make ${file} invalid: ${added[0]?.message}`);
  const fact = concept.facts.find((f) => f.id === change.fact.id);
  need(fact !== undefined, `the written file does not hold fact '${change.fact.id}'`);
  const wanted = change.value;
  if (wanted === PLACEHOLDER) {
    need(
      fact?.state === "placeholder",
      `the written file does not read back as the placeholder of '${change.fact.id}'`,
    );
  } else
    need(
      fact?.state === "present" && claimedText(fact.value ?? "") === claimedText(wanted),
      `the written file does not read back as the new value of '${change.fact.id}'`,
    );
  factKeysReadBack(change, fact as Fact);
}

/** The written fact holds every managed key the change sets, and none it removes. */
export function factKeysReadBack(change: ChangeSet, fact: Fact): void {
  const written = fact as unknown as Record<string, unknown>;
  for (const key of SPEC_KEYS) {
    const asked = change.fact[key];
    if (asked === undefined) continue;
    // A fact holds the id of its source as `sourceId`; `source` is the recipe it names.
    const got = key === "source" ? written.sourceId : written[key];
    need(same(got, asked), `the written '${key}' of '${change.fact.id}' does not read back`);
  }
  for (const key of change.unset ?? []) {
    need(written[key] === undefined, `the '${key}' of '${change.fact.id}' was not removed`);
  }
}

export type { Locus, SourceRecipe };

// --- log.md ---------------------------------------------------------------------------------------

/** The new text of `log.md` with one entry added (newest first, grouped by date). */
export function applyLogEntry(
  previous: string | null,
  date: string,
  entry: NonNullable<ChangeSet["log"]>,
): string {
  const bullet = `* **${entry.kind}**: ${entry.text.replace(/\s+/g, " ").trim()}`;
  if (previous === null) {
    return `---\ntype: Log\n---\n\n# Update Log\n\n## ${date}\n${bullet}\n`;
  }
  const bom = previous.startsWith("﻿");
  const text = bom ? previous.slice(1) : previous;
  const nl = newlineOf(text);
  const blocks = scanMarkdown(text);
  const starts = lineStarts(text);
  const groups = blocks.headings.filter((h) => h.level === 2);
  const same = groups.find((h) => h.text === date);
  let splice: Splice;
  if (same) {
    // Past a blank line under the heading, so the new bullet joins the list below it.
    let first = same.bodyStart;
    while (first < blocks.lines.length && /^[ \t]*$/.test(blocks.lines[first] as string)) first++;
    const joins = first < blocks.lines.length && !/^#/.test(blocks.lines[first] as string);
    const at = starts[joins ? first : same.bodyStart] ?? text.length;
    const lead = at === text.length && !/[\r\n]$/.test(text) ? nl : "";
    splice = { start: at, end: at, text: `${lead}${bullet}${nl}` };
  } else if (groups[0]) {
    const at = starts[groups[0].line] as number;
    splice = { start: at, end: at, text: `## ${date}${nl}${bullet}${nl}${nl}` };
  } else {
    const end = text.length;
    const lead = /[\r\n]$/.test(text) ? nl : `${nl}${nl}`;
    splice = { start: end, end, text: `${lead}## ${date}${nl}${bullet}${nl}` };
  }
  const out = applySplices(text, [splice]);
  return bom ? `﻿${out}` : out;
}

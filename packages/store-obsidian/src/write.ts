// Turning a change set into the new text of a note and the new sidecar. A note is changed only
// where its fact lives: the content of one section (or code block, or frontmatter field) is
// replaced and every other byte stays. Provenance, recipes and pins go to the sidecar, never into
// the note. The result is read back before it is handed out: a change that would be read
// differently from what was asked for is an error, never a file.

import {
  type ChangeSet,
  canonicalValue,
  claimedText,
  conceptIdProblem,
  type FactSpec,
  isDatetime,
  isFactId,
  isPlainObject,
  PLACEHOLDER,
  type SourceRef,
  type StoreConfig,
  scanMarkdown,
  validateFactSpec,
  validateSourceRecipe,
} from "@castellotti/core";
import {
  applySplices,
  bodyEdits,
  ChangeError,
  FrontmatterEditor,
  fieldValue,
  IssueList,
  lineStarts,
  newlineOf,
  renderYaml,
  resolveLocus,
  unsetProblem,
} from "@castellotti/store-okf";
import { parseNote, readNoteFrontmatter } from "./note.ts";
import type { Sidecar, SidecarNote } from "./sidecar.ts";
import { isVaultPath, type Scope } from "./vault.ts";
import { flattenWikilinks } from "./wikilinks.ts";

/** The keys of a fact entry Silica manages, in the order they are written. */
const SPEC_KEYS = ["at", "source", "mode", "extract", "pin", "attest"] as const;

function same(a: unknown, b: unknown): boolean {
  return canonicalValue(a) === canonicalValue(b);
}

function need(ok: boolean, message: string): void {
  if (!ok) throw new ChangeError(message);
}

/** The managed keys of a fact entry that are set. */
function pick(spec: FactSpec): Partial<Record<(typeof SPEC_KEYS)[number], unknown>> {
  const out: Partial<Record<(typeof SPEC_KEYS)[number], unknown>> = {};
  for (const key of SPEC_KEYS) if (spec[key] !== undefined) out[key] = spec[key];
  return out;
}

/**
 * Applies one change: returns the new text of the note and changes `sidecar` in place (pass a
 * copy). Throws {@link ChangeError} for a change that cannot be written. The caller compares the
 * returned text with the old one; an unchanged note and an unchanged sidecar mean no edit.
 */
export function applyVaultChange(
  change: ChangeSet,
  previous: string | null,
  sidecar: Sidecar,
  config: StoreConfig,
  scope: Scope,
): string {
  need(typeof change.concept === "string", "the change names no concept");
  const problem = conceptIdProblem(change.concept);
  need(problem === undefined, `concept id ${problem}`);
  need(
    isVaultPath(`${change.concept}.md`, scope, config.exclude),
    `'${change.concept}' is outside the part of the vault Silica serves`,
  );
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
  const before = structuredClone(sidecar.notes[change.concept]);
  sidecar.notes[change.concept] ??= {};
  const entry = sidecar.notes[change.concept] as SidecarNote;
  updateEntry(entry, change, file);

  const base = previous ?? template(change);
  const bom = base.startsWith("﻿");
  const text = bom ? base.slice(1) : base;
  const next = writeLocus(change, text, file);
  const out = bom ? `﻿${next}` : next;
  check(change, previous, out, before, entry, file, config);
  return out;
}

function template(change: ChangeSet): string {
  const c = change.newConcept as NonNullable<ChangeSet["newConcept"]>;
  const fm = renderYaml(
    {
      title: c.title,
      type: c.type,
      ...(c.description !== undefined ? { description: c.description } : {}),
      ...(c.tags !== undefined && c.tags.length > 0 ? { tags: c.tags } : {}),
    },
    [],
  );
  return `---\n${fm}\n---\n\n# ${c.title}\n`;
}

/** The sidecar entry after the change: the recipe, the reference, the fact entry, the stamps. */
function updateEntry(entry: SidecarNote, change: ChangeSet, file: string): void {
  const spec = change.fact;
  need(entry.facts === undefined || Array.isArray(entry.facts), `'facts' of ${file} is not a list`);
  need(
    entry.sources === undefined || isPlainObject(entry.sources),
    `'sources' of ${file} is not a mapping`,
  );
  need(entry.refs === undefined || Array.isArray(entry.refs), `'refs' of ${file} is not a list`);
  entry.facts ??= [];
  const facts = entry.facts;
  const index = facts.findIndex((f) => isPlainObject(f) && f.id === spec.id);
  if (change.op === "update-fact") need(index !== -1, `no fact '${spec.id}' in ${file}`);
  else need(index === -1, `fact '${spec.id}' already exists in ${file}`);
  unsetProblem(change);
  if (index === -1) {
    facts.push({ id: spec.id, ...pick(spec) });
  } else {
    const existing = facts[index] as Record<string, unknown>;
    for (const [key, value] of Object.entries(pick(spec))) {
      if (!same(existing[key], value)) existing[key] = value;
    }
    for (const key of change.unset ?? []) delete existing[key];
  }

  const source = change.source;
  if (source !== undefined) {
    entry.sources ??= {};
    const recipes = entry.sources;
    const known = recipes[source.id];
    if (known === undefined) recipes[source.id] = source.recipe;
    else need(same(known, source.recipe), `source '${source.id}' already has a different recipe`);
    mergeRef(entry, source);
  }

  const stamp = change.stamp;
  if (stamp?.generated) entry.generated = { by: stamp.by, at: stamp.at };
  if (stamp?.verified) {
    entry.verified = {
      by: stamp.by.startsWith("process:") ? stamp.by : `process:${stamp.by}`,
      at: stamp.at,
    };
  }
}

/** `refs` is merge-only: an entry is added, never changed or removed. */
function mergeRef(entry: SidecarNote, source: SourceRef): void {
  entry.refs ??= [];
  const refs = entry.refs;
  const found = refs.find((r) => r.id === source.id);
  if (found !== undefined) {
    need(
      found.resource === source.resource,
      `source '${source.id}' already names a different resource`,
    );
    return;
  }
  refs.push({
    id: source.id,
    resource: source.resource,
    ...(source.title !== undefined ? { title: source.title } : {}),
  });
}

/** The note's text with the locus holding the new value; the rest of the note is not touched. */
function writeLocus(change: ChangeSet, text: string, file: string): string {
  const blocks = scanMarkdown(text);
  const at = change.fact.at;
  const fm = readNoteFrontmatter(blocks, file, new IssueList());
  const current = resolveLocus(at, blocks, fm);
  // The note holds links, the change holds what a reader sees: compare the latter.
  const holds =
    current.state === "present" &&
    claimedText(flattenWikilinks(current.value ?? "")) === claimedText(change.value);
  if (holds) return text;
  if ("field" in at) {
    need(fm !== undefined, `${file} has no readable frontmatter to hold the field '${at.field}'`);
    const starts = lineStarts(text);
    const fmStart = starts[1] as number;
    const fmEnd = starts[blocks.start - 1] as number;
    const editor = new FrontmatterEditor(text.slice(fmStart, fmEnd), fmStart, newlineOf(text));
    editor.set([at.field], fieldValue(change.value, (fm as Record<string, unknown>)[at.field]));
    return applySplices(text, editor.splices);
  }
  return applySplices(text, bodyEdits(text, { at, value: change.value }));
}

/** Reads the written note and sidecar entry back: they must be valid and say what was asked. */
function check(
  change: ChangeSet,
  previous: string | null,
  next: string,
  before: SidecarNote | undefined,
  after: SidecarNote,
  file: string,
  config: StoreConfig,
): void {
  const known = new IssueList();
  if (previous !== null) parseNote(change.concept, file, previous, before, config, known);
  const issues = new IssueList();
  const concept = parseNote(change.concept, file, next, after, config, issues);
  const seen = new Set(known.issues.map((i) => `${i.rule} ${i.path ?? ""} ${i.message}`));
  const added = issues.issues.filter(
    (i) => i.severity === "error" && !seen.has(`${i.rule} ${i.path ?? ""} ${i.message}`),
  );
  need(added.length === 0, `the change would make ${file} invalid: ${added[0]?.message}`);
  need(concept !== undefined, `${file} would no longer be read as a note with facts`);
  const fact = concept?.facts.find((f) => f.id === change.fact.id);
  need(fact !== undefined, `the written note does not hold fact '${change.fact.id}'`);
  if (change.value === PLACEHOLDER) {
    need(
      fact?.state === "placeholder",
      `the written note does not read back as the placeholder of '${change.fact.id}'`,
    );
  } else {
    need(
      fact?.state === "present" &&
        claimedText(fact.value ?? "") === claimedText(flattenWikilinks(change.value)),
      `the written note does not read back as the new value of '${change.fact.id}'`,
    );
  }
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

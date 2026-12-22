// Changed-fact detection (C.9.1 step 1): a pure function over two views of a store. A change is
// *in a fact* when applying the head's version of each changed fact to the base reproduces the
// head's files, apart from the metadata Silica keeps for itself (`verified`, `generated`,
// `sources`, the fact entries in `x-silica`, and the `log.md` entry). Anything else is
// `outside-fact` and needs a person.

import {
  type ChangeSet,
  canonicalValue,
  type Fact,
  NOTE_TYPE,
  noteTagsProblem,
  PLACEHOLDER,
  type StoreConfig,
  scanMarkdown,
  sourceResource,
  stripFootnotes,
} from "@castellotti/core";
import { applyChangeToConcept, conceptPlaceProblem, parseYaml } from "@castellotti/store-okf";

/** One revision of a store: all its facts, and the files that differ between the two revisions. */
export interface Side {
  facts: readonly Fact[];
  /** Bundle-relative path → text, for each path changed between the revisions; null if absent. */
  files: ReadonlyMap<string, string | null>;
  config: StoreConfig;
}

/** A fact the change adds or alters, as the head has it. */
export interface ChangedFact {
  fact: Fact;
  before?: Fact;
}

export interface OutsideChange {
  path: string;
  reason: string;
}

export interface Diff {
  changed: ChangedFact[];
  outside: OutsideChange[];
}

/** Frontmatter keys Silica keeps for itself; changes to them are not outside a fact. */
const OWN_KEYS = new Set(["verified", "generated", "sources"]);
/** Files Silica writes besides concepts. */
const LOG_FILE = "log.md";

function same(a: Fact, b: Fact): boolean {
  const print = (f: Fact) =>
    canonicalValue({
      at: f.at,
      state: f.state,
      value: f.value ?? null,
      source: f.sourceId ?? null,
      recipe: f.source ?? null,
      mode: f.mode ?? null,
      extract: f.extract ?? null,
      pin: f.pin ?? null,
      attest: f.attest ?? null,
    });
  return print(a) === print(b);
}

/** The change that gives a concept the head's version of one fact. */
function changeFor(fact: Fact, existed: boolean): ChangeSet {
  return {
    store: "",
    concept: fact.concept,
    op: existed ? "update-fact" : "create-fact",
    fact: {
      id: fact.id,
      at: fact.at,
      ...(fact.sourceId !== undefined ? { source: fact.sourceId } : {}),
      ...(fact.mode !== undefined ? { mode: fact.mode } : {}),
      ...(fact.extract !== undefined ? { extract: fact.extract } : {}),
      ...(fact.pin !== undefined ? { pin: fact.pin } : {}),
      ...(fact.attest !== undefined ? { attest: fact.attest } : {}),
    },
    value: fact.state === "present" ? (fact.value ?? "") : PLACEHOLDER,
  };
}

interface Parts {
  frontmatter: Record<string, unknown>;
  body: string;
}

function partsOf(text: string): Parts | undefined {
  const blocks = scanMarkdown(text);
  const raw = blocks.start === 0 ? "" : blocks.lines.slice(1, blocks.start - 1).join("\n");
  const parsed = parseYaml(raw);
  if (!parsed.ok) return undefined;
  const value = parsed.value;
  const frontmatter =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? { ...(value as Record<string, unknown>) }
      : {};
  return { frontmatter, body: blocks.lines.slice(blocks.start).join("\n") };
}

/** The frontmatter without Silica's own keys and without the fact entries of `x-silica`. */
function others(frontmatter: Record<string, unknown>): string {
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(frontmatter)) {
    if (OWN_KEYS.has(key)) continue;
    if (key === "x-silica" && typeof value === "object" && value !== null) {
      const { facts: _facts, sources: _sources, ...more } = value as Record<string, unknown>;
      rest[key] = more;
    } else {
      rest[key] = value;
    }
  }
  return canonicalValue(rest) ?? "";
}

/** Whether a recipe the base had under `x-silica.sources` is gone or different in the head. */
function recipesChanged(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown>,
): boolean {
  const recipes = (fm: Record<string, unknown> | undefined): Record<string, unknown> => {
    const x = fm?.["x-silica"];
    const r = typeof x === "object" && x !== null ? (x as Record<string, unknown>).sources : {};
    return typeof r === "object" && r !== null ? (r as Record<string, unknown>) : {};
  };
  const was = recipes(before);
  const now = recipes(after);
  return Object.keys(was).some((id) => canonicalValue(was[id]) !== canonicalValue(now[id]));
}

export function diffStores(base: Side, head: Side): Diff {
  const baseFacts = new Map(base.facts.map((f) => [f.key as string, f]));
  const headFacts = new Map(head.facts.map((f) => [f.key as string, f]));
  const changed: ChangedFact[] = [];
  const outside: OutsideChange[] = [];
  const paths = new Set([...base.files.keys(), ...head.files.keys()]);

  for (const path of [...paths].sort()) {
    const before = base.files.get(path) ?? null;
    const after = head.files.get(path) ?? null;
    if (before === after) continue;
    if (path === LOG_FILE) continue; // Silica's own log
    if (!path.endsWith(".md") || path.startsWith(".")) {
      outside.push({
        path,
        reason:
          before === null
            ? "a file was added"
            : after === null
              ? "a file was removed"
              : "a file other than a concept was changed",
      });
      continue;
    }
    const concept = path.slice(0, -3);
    const inHead = head.facts.filter((f) => f.concept === concept);
    const inBase = base.facts.filter((f) => f.concept === concept);
    if (after === null) {
      outside.push({ path, reason: "the concept was removed" });
      continue;
    }
    const touched = inHead.filter((f) => {
      const old = baseFacts.get(f.key as string);
      return old === undefined || !same(old, f);
    });
    for (const fact of touched) {
      const old = baseFacts.get(fact.key as string);
      changed.push({ fact, ...(old ? { before: old } : {}) });
    }
    if (before === null) {
      // A note a person taught (only attested facts) is read whole: if it is exactly the note
      // Silica's writer makes from its facts, nothing in it is outside them.
      if (attestedNote(concept, inHead, after, head.config)) continue;
      outside.push({
        path,
        reason: "a new concept; its facts are checked, but a person reads the rest",
      });
      continue;
    }
    const removed = inBase.filter((f) => !headFacts.has(f.key as string));
    if (removed.length > 0) {
      outside.push({ path, reason: `facts were removed: ${removed.map((f) => f.id).join(", ")}` });
    }
    const modeless = touched.filter((f) => f.mode === undefined);
    for (const fact of modeless) {
      outside.push({ path, reason: `${fact.key} has no source to check it against` });
    }
    if (removed.length > 0 || modeless.length > 0) continue;

    // Replay the head's version of each changed fact on the base and compare with the head.
    let replayed = before;
    try {
      for (const fact of touched) {
        const next = applyChangeToConcept(
          changeFor(fact, baseFacts.has(fact.key as string)),
          replayed,
          head.config,
        );
        if (next !== undefined) replayed = next;
      }
    } catch (e) {
      outside.push({ path, reason: `the change could not be replayed: ${(e as Error).message}` });
      continue;
    }
    const reason = replayDiffers(replayed, after, before);
    if (reason !== undefined) outside.push({ path, reason });
  }
  return { changed, outside };
}

/** Why the head's file is not the replayed one apart from Silica's own keys, if it is not. */
function replayDiffers(replayed: string, after: string, before: string | null): string | undefined {
  const a = partsOf(replayed);
  const b = partsOf(after);
  if (a === undefined || b === undefined) return "the frontmatter could not be read";
  if (a.body !== b.body) return "text outside the facts was changed";
  if (before !== null && recipesChanged(partsOf(before)?.frontmatter, b.frontmatter)) {
    return "a source recipe that was already there was changed";
  }
  if (others(a.frontmatter) !== others(b.frontmatter)) {
    return "frontmatter other than the facts' own keys was changed";
  }
  return undefined;
}

/**
 * Whether a new concept is a note a person taught, and nothing else: in the folder the store's
 * (base) policy makes notes in, where the store takes attested submissions; every fact attested;
 * and the file exactly what the submit gate writes from those facts (type `Note`, the title, valid
 * tags, no description, the one attestation source), every frontmatter key included.
 */
function attestedNote(
  concept: string,
  facts: readonly Fact[],
  after: string,
  config: StoreConfig,
): boolean {
  const folder = config.teach?.folder;
  if (
    folder === undefined ||
    !concept.startsWith(`${folder}/`) ||
    conceptPlaceProblem(concept, config.exclude) !== undefined ||
    !config.sources.allowAttestedSubmissions ||
    config.write.attribution !== "credit"
  ) {
    return false;
  }
  if (
    facts.length === 0 ||
    facts.some(
      (f) => f.mode !== "attested" || f.state !== "present" || f.source?.kind !== "attested",
    )
  ) {
    return false;
  }
  const head = partsOf(after);
  const { type, title, description, tags } = head?.frontmatter ?? {};
  if (type !== NOTE_TYPE || typeof title !== "string" || description !== undefined) return false;
  if (
    tags !== undefined &&
    (!Array.isArray(tags) || tags.length === 0 || noteTagsProblem(tags) !== undefined)
  ) {
    return false;
  }
  let replayed: string | null = null;
  try {
    for (const fact of facts) {
      // The gate writes the value with its source's footnote; the value read back carries the
      // reference, so it is replayed without it (anything else stripped shows as a change).
      const change: ChangeSet = {
        ...changeFor(fact, false),
        value: stripFootnotes(fact.value ?? ""),
        source: {
          id: fact.sourceId ?? "",
          resource: sourceResource({ kind: "attested" }),
          recipe: { kind: "attested" },
        },
      };
      const next = applyChangeToConcept(
        replayed === null
          ? {
              ...change,
              op: "create-concept",
              newConcept: {
                type,
                title,
                ...(tags !== undefined ? { tags: tags as string[] } : {}),
              },
            }
          : change,
        replayed,
        config,
      );
      if (next !== undefined) replayed = next;
    }
  } catch {
    return false;
  }
  const made = replayed === null ? undefined : partsOf(replayed);
  if (made === undefined || head === undefined || made.body !== head.body) return false;
  // Only the timestamps Silica stamps may differ; `sources[]` and every recipe must be the gate's.
  const stamped = ({ verified: _v, generated: _g, ...rest }: Record<string, unknown>) =>
    canonicalValue(rest);
  return stamped(made.frontmatter) === stamped(head.frontmatter);
}

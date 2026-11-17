// The sidecar: what Silica knows about a vault's notes, kept in one JSON file so that no note has
// to carry it. Keyed by the note's vault-relative path without `.md` (the concept id).
//
//   { "v": 1,
//     "notes": { "wiki/concepts/service-a": {
//       "sources": { "<id>": <source recipe> },
//       "refs":    [ { "id", "resource", "title"? } ],
//       "facts":   [ { "id", "at", "source"?, "mode"?, "extract"?, "pin"?, "attest"? } ],
//       "generated": { "by", "at" }, "verified": { "by", "at" } } } }
//
// `sources` and `facts` are the `x-silica` block of an OKF concept; `refs` is OKF's `sources[]`.

import { isPlainObject, type SourceRef } from "@castellotti/core";
import type { IssueList } from "@castellotti/store-okf";

/** Vault-relative path of the sidecar. */
export const SIDECAR_FILE = ".silica/facts.json";

/** The keys of a note entry that Silica manages, in the order they are written. */
const ENTRY_KEYS = ["sources", "refs", "facts", "generated", "verified"] as const;

export interface SidecarNote {
  sources?: Record<string, unknown>;
  refs?: SourceRef[];
  facts?: Array<Record<string, unknown>>;
  generated?: { by: string; at: string };
  verified?: { by: string; at: string };
  /** Keys this version does not know are kept as they are. */
  [other: string]: unknown;
}

export interface Sidecar {
  v: 1;
  notes: Record<string, SidecarNote>;
}

export function emptySidecar(): Sidecar {
  return { v: 1, notes: {} };
}

/**
 * Reads the sidecar's text. Tolerant: what is wrong is reported and the rest is served. A file
 * that is not valid JSON is an error and serves no entries.
 */
export function parseSidecar(text: string | undefined, issues: IssueList): Sidecar {
  if (text === undefined) return emptySidecar();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    issues.error("sidecar", SIDECAR_FILE, `not valid JSON: ${(e as Error).message}`);
    return emptySidecar();
  }
  if (!isPlainObject(value)) {
    issues.error("sidecar", SIDECAR_FILE, "must be a JSON object");
    return emptySidecar();
  }
  if (value.v !== 1) {
    issues.error("sidecar", SIDECAR_FILE, "'v' must be 1", "v");
  }
  const notes: Record<string, SidecarNote> = {};
  if (value.notes !== undefined && !isPlainObject(value.notes)) {
    issues.error("sidecar", SIDECAR_FILE, "'notes' must be an object", "notes");
  } else if (isPlainObject(value.notes)) {
    for (const [id, entry] of Object.entries(value.notes)) {
      if (isPlainObject(entry)) notes[id] = entry as SidecarNote;
      else issues.error("sidecar", SIDECAR_FILE, "a note entry must be an object", `notes.${id}`);
    }
  }
  return { v: 1, notes };
}

/** The `x-silica` block of a note entry, as `readXSilica` takes it. */
export function xSilicaOf(entry: SidecarNote): unknown {
  return { v: 1, sources: entry.sources ?? {}, facts: entry.facts ?? [] };
}

/** `refs` entries that have an id and a resource, by id. */
export function refsOf(entry: SidecarNote, id: string, issues: IssueList): Map<string, SourceRef> {
  const out = new Map<string, SourceRef>();
  if (entry.refs === undefined) return out;
  if (!Array.isArray(entry.refs)) {
    issues.warn("sidecar", SIDECAR_FILE, "'refs' should be a list", `notes.${id}.refs`);
    return out;
  }
  entry.refs.forEach((ref: unknown, i) => {
    const path = `notes.${id}.refs[${i}]`;
    if (
      !isPlainObject(ref) ||
      typeof ref.id !== "string" ||
      typeof ref.resource !== "string" ||
      ref.id === "" ||
      ref.resource === ""
    ) {
      issues.warn("sidecar", SIDECAR_FILE, "a ref needs an 'id' and a 'resource'", path);
      return;
    }
    if (out.has(ref.id)) {
      issues.warn("sidecar", SIDECAR_FILE, `source id '${ref.id}' is used more than once`, path);
      return;
    }
    out.set(ref.id, {
      id: ref.id,
      resource: ref.resource,
      ...(typeof ref.title === "string" && ref.title !== "" ? { title: ref.title } : {}),
    });
  });
  return out;
}

/** An entry with its managed keys in the order they are written; other keys follow, unchanged. */
function ordered(entry: SidecarNote): SidecarNote {
  const out: Record<string, unknown> = {};
  for (const key of ENTRY_KEYS) if (entry[key] !== undefined) out[key] = entry[key];
  for (const [key, value] of Object.entries(entry)) if (!(key in out)) out[key] = value;
  return out;
}

/** The sidecar as text: notes in path order, two-space indent, a final newline. */
export function renderSidecar(sidecar: Sidecar): string {
  const notes: Record<string, SidecarNote> = {};
  for (const id of Object.keys(sidecar.notes).sort()) {
    notes[id] = ordered(sidecar.notes[id] as SidecarNote);
  }
  return `${JSON.stringify({ v: 1, notes }, null, 2)}\n`;
}

/** A copy that can be changed without touching the original. */
export function cloneSidecar(sidecar: Sidecar): Sidecar {
  return structuredClone(sidecar);
}

// One OKF concept file read as Silica facts.

import {
  claimedText,
  extractTerms,
  type Fact,
  type FactSpec,
  factFingerprint,
  formatFactKey,
  isDatetime,
  isPlainObject,
  type MdBlocks,
  readXSilica,
  type SourceRef,
  type StoreConfig,
  type StoreListing,
  scanMarkdown,
  type XSilica,
} from "@castellotti/core";
import type { IssueList } from "./issues.ts";
import { resolveLocus } from "./locus.ts";
import { parseYaml } from "./yaml.ts";

/** Fact id of the single fact served for a concept that declares none: its whole body. */
export const BODY_FACT_ID = "body";

export interface Concept {
  /** OKF concept id: bundle-relative path without `.md`. */
  id: string;
  /** Bundle-relative file path. */
  file: string;
  /** OKF `title`, or the file name when there is none. */
  title: string;
  type?: string;
  description?: string;
  tags: string[];
  aliases: string[];
  /** Declared facts in declaration order, or the single body fact. */
  facts: Fact[];
  /** The store this concept lists: `x-silica.store` of a `Knowledge Store` concept. */
  listing?: StoreListing;
}

/** The OKF type of a directory entry. */
export const KNOWLEDGE_STORE_TYPE = "Knowledge Store";

/** Reads a frontmatter block: undefined when there is none or it is not a YAML mapping. */
export function readFrontmatter(
  blocks: MdBlocks,
  file: string,
  issues: IssueList,
): Record<string, unknown> | undefined {
  if (blocks.start === 0) {
    const unclosed = blocks.lines[0]?.trimEnd() === "---";
    issues.error(
      "okf-frontmatter",
      file,
      unclosed ? "the frontmatter block is not closed" : "has no frontmatter block",
    );
    return undefined;
  }
  const parsed = parseYaml(blocks.lines.slice(1, blocks.start - 1).join("\n"));
  if (!parsed.ok) {
    issues.error("okf-frontmatter", file, `frontmatter is not valid YAML: ${parsed.message}`);
    return undefined;
  }
  if (parsed.value === null) return {};
  if (!isPlainObject(parsed.value)) {
    issues.error("okf-frontmatter", file, "frontmatter must be a YAML mapping");
    return undefined;
  }
  return parsed.value;
}

/**
 * Parses a concept. Tolerant: whatever is wrong is reported in `issues`, and the concept is
 * still served. A concept that declares no facts (no valid `x-silica` block, or an empty fact
 * list) is served as one fact holding its whole body, with no source.
 */
export function parseConcept(
  id: string,
  file: string,
  text: string,
  config: StoreConfig,
  issues: IssueList,
): Concept {
  const blocks = scanMarkdown(text);
  const fm = readFrontmatter(blocks, file, issues);

  const type = nonEmptyString(fm?.type);
  if (fm !== undefined && type === undefined) {
    issues.error("okf-type", file, "frontmatter needs a non-empty 'type'", "type");
  }
  const concept: Concept = {
    id,
    file,
    title: nonEmptyString(fm?.title) ?? (id.split("/").at(-1) as string),
    tags: stringList(fm?.tags),
    aliases: stringList(fm?.aliases),
    facts: [],
  };
  if (type !== undefined) concept.type = type;
  const description = nonEmptyString(fm?.description);
  if (description !== undefined) concept.description = description;

  const sources = fm === undefined ? new Map() : readSources(fm, file, issues);
  if (fm !== undefined) checkTimestamps(fm, file, issues);
  reportDuplicateHeadings(blocks, file, issues);

  const { xs, storeInvalid, unpinned } =
    fm === undefined
      ? { xs: undefined, storeInvalid: false, unpinned: [] }
      : readBlock(fm, file, issues);
  // An invalid x-silica block or listing was reported already; do not report a missing listing
  // on top.
  const invalidBlock =
    (xs === undefined && fm !== undefined && Object.hasOwn(fm, "x-silica")) || storeInvalid;
  if (!invalidBlock) checkListing(concept, xs, file, config, issues);
  const declared = xs !== undefined && xs.facts.length > 0;
  const specs: FactSpec[] = declared ? xs.facts : [{ id: BODY_FACT_ID, at: { body: true } }];
  specs.forEach((spec, i) => {
    const fact = buildFact(concept, spec, blocks, fm, xs, sources);
    const restorable = unpinned.find((u) => u.id === spec.id);
    if (restorable !== undefined) {
      const full = buildFact(concept, restorable, blocks, fm, xs, sources);
      fact.unpinned = {
        ...(full.mode !== undefined ? { mode: full.mode } : {}),
        ...(full.sourceId !== undefined ? { sourceId: full.sourceId } : {}),
        ...(full.source !== undefined ? { source: full.source } : {}),
        ...(full.sourceRef !== undefined ? { sourceRef: full.sourceRef } : {}),
        ...(full.extract !== undefined ? { extract: full.extract } : {}),
      };
    }
    if (declared) checkFact(fact, `x-silica.facts[${i}]`, file, config, issues);
    concept.facts.push(fact);
  });
  return concept;
}

/**
 * A directory entry is a `Knowledge Store` concept with `x-silica.store`, in a store whose role is
 * `directory`. Anything else that lists a store, or a Knowledge Store concept without a listing,
 * is reported; only a complete entry is kept as `concept.listing`.
 */
function checkListing(
  concept: Concept,
  xs: XSilica | undefined,
  file: string,
  config: StoreConfig,
  issues: IssueList,
): void {
  const isEntryType = concept.type === KNOWLEDGE_STORE_TYPE;
  if (xs?.store === undefined) {
    if (isEntryType && config.role === "directory") {
      issues.error(
        "directory-entry",
        file,
        "a Knowledge Store concept needs x-silica.store",
        "x-silica",
      );
    }
    return;
  }
  if (config.role !== "directory") {
    issues.warn(
      "directory-entry",
      file,
      "lists a store, but this store's role is not 'directory'; the entry is ignored",
      "x-silica.store",
    );
    return;
  }
  if (!isEntryType) {
    issues.error(
      "directory-entry",
      file,
      `a concept that lists a store must have type '${KNOWLEDGE_STORE_TYPE}'`,
      "type",
    );
    return;
  }
  concept.listing = xs.store;
}

export function buildFact(
  concept: Concept,
  spec: FactSpec,
  blocks: MdBlocks,
  fm: Record<string, unknown> | undefined,
  xs: XSilica | undefined,
  sources: Map<string, SourceRef>,
): Fact {
  const locus = resolveLocus(spec.at, blocks, fm);
  const fact: Fact = {
    key: formatFactKey(concept.id, spec.id),
    concept: concept.id,
    id: spec.id,
    title: concept.title,
    at: spec.at,
    state: locus.state,
  };
  if (locus.state === "present") fact.value = locus.value as string;
  if (spec.source !== undefined) {
    fact.sourceId = spec.source;
    const recipe = xs?.sources[spec.source];
    if (recipe !== undefined) fact.source = recipe;
    const ref = sources.get(spec.source);
    if (ref !== undefined) fact.sourceRef = ref;
  }
  if (spec.mode !== undefined) fact.mode = spec.mode;
  if (spec.extract !== undefined) fact.extract = spec.extract;
  if (spec.pin !== undefined) fact.pin = spec.pin;
  if (spec.attest !== undefined) fact.attest = spec.attest;
  return fact;
}

export function checkFact(
  fact: Fact,
  path: string,
  file: string,
  config: StoreConfig,
  issues: IssueList,
): void {
  if (fact.state === "absent") {
    issues.warn("fact-locus", file, `the locus of fact '${fact.id}' does not exist`, `${path}.at`);
  }
  if (fact.sourceId === undefined && fact.state === "present") {
    issues.warn(
      "fact-source",
      file,
      fact.mode === "attested"
        ? `attested fact '${fact.id}' names no source; cite one of kind 'attested'`
        : `fact '${fact.id}' names no source recipe, so it cannot be checked`,
      `${path}.source`,
    );
  }
  if (fact.source !== undefined && fact.sourceRef === undefined) {
    issues.warn(
      "fact-source",
      file,
      `source '${fact.sourceId}' has a recipe but no entry with a resource in 'sources'`,
      `${path}.source`,
    );
  }
  checkPin(fact, path, file, issues);
  if (fact.extract?.kind === "regex" && !config.sources.allowRegexExtractor) {
    issues.warn(
      "fact-extract",
      file,
      "uses the regex extractor, which this store's config does not allow; it cannot be verified",
      `${path}.extract`,
    );
  }
}

/**
 * Pins that cannot do their job. A pin speaks for a fact only while `pin.fact` equals the fact's
 * current fingerprint, so a pin without it, or with an old one, can never report `unchanged`; and
 * a `pinned` fact with no checkable term can only ever become `stale`.
 */
function checkPin(fact: Fact, path: string, file: string, issues: IssueList): void {
  if (fact.state !== "present" || fact.value === undefined) return;
  if (fact.mode === "pinned" && extractTerms(claimedText(fact.value)).length === 0) {
    issues.warn(
      "fact-pin",
      file,
      `pinned fact '${fact.id}' has no checkable term (a number, version, name or code span), so once its source changes it can only be reported stale`,
      `${path}.mode`,
    );
  }
  if (fact.pin === undefined) return;
  if (fact.pin.fact === undefined) {
    issues.warn(
      "fact-pin",
      file,
      `the pin of fact '${fact.id}' has no fact fingerprint, so it can never report unchanged: re-pin this fact`,
      `${path}.pin`,
    );
  } else if (fact.source !== undefined && fact.pin.fact !== factFingerprint(fact)) {
    issues.warn(
      "fact-pin",
      file,
      `the pin of fact '${fact.id}' was made for a different value, source or extractor, so it can never report unchanged: re-pin this fact`,
      `${path}.pin.fact`,
    );
  }
}

/**
 * Reads the `x-silica` block, keeping what is valid: one bad fact entry or recipe is an error but
 * leaves the others served. Only a block that cannot be read at all gives no `xs`.
 */
function readBlock(
  fm: Record<string, unknown>,
  file: string,
  issues: IssueList,
): { xs: XSilica | undefined; storeInvalid: boolean; unpinned: FactSpec[] } {
  if (!Object.hasOwn(fm, "x-silica")) return { xs: undefined, storeInvalid: false, unpinned: [] };
  const result = readXSilica(fm["x-silica"]);
  for (const w of result.warnings) issues.warn("x-silica", file, w.message, w.path);
  for (const e of result.errors) issues.error("x-silica", file, e.message, e.path);
  return result.ok
    ? { xs: result.value, storeInvalid: result.storeInvalid, unpinned: result.unpinned }
    : { xs: undefined, storeInvalid: false, unpinned: [] };
}

/** OKF `sources[]` entries with an id and a resource, by id. Others are tolerated and reported. */
function readSources(
  fm: Record<string, unknown>,
  file: string,
  issues: IssueList,
): Map<string, SourceRef> {
  const out = new Map<string, SourceRef>();
  if (fm.sources === undefined) return out;
  if (!Array.isArray(fm.sources)) {
    issues.warn("okf-source", file, "'sources' should be a list", "sources");
    return out;
  }
  fm.sources.forEach((entry: unknown, i) => {
    const path = `sources[${i}]`;
    if (!isPlainObject(entry)) {
      issues.warn("okf-source", file, "a source entry should be a mapping", path);
      return;
    }
    const resource = nonEmptyString(entry.resource);
    if (resource === undefined) {
      issues.warn("okf-source", file, "a source entry needs a 'resource'", `${path}.resource`);
    }
    const id = nonEmptyString(entry.id);
    if (id === undefined || resource === undefined) return;
    if (out.has(id)) {
      issues.warn("okf-source", file, `source id '${id}' is used more than once`, `${path}.id`);
      return;
    }
    const ref: SourceRef = { id, resource };
    const title = nonEmptyString(entry.title);
    if (title !== undefined) ref.title = title;
    out.set(id, ref);
  });
  return out;
}

/** OKF timestamps are ISO 8601 datetimes with a UTC offset. Producer rule: reported as a warning. */
function checkTimestamps(fm: Record<string, unknown>, file: string, issues: IssueList): void {
  const check = (v: unknown, path: string) => {
    if (v !== undefined && !(typeof v === "string" && isDatetime(v))) {
      issues.warn("okf-timestamp", file, "should be an ISO 8601 datetime with a UTC offset", path);
    }
  };
  if (isPlainObject(fm.generated)) check(fm.generated.at, "generated.at");
  // A bare `verified` mapping is a one-element list (OKF §5.2).
  const verified = isPlainObject(fm.verified) ? [fm.verified] : fm.verified;
  if (Array.isArray(verified)) {
    verified.forEach((v: unknown, i) => {
      if (isPlainObject(v)) check(v.at, `verified[${i}].at`);
    });
  }
  check(fm.stale_after, "stale_after");
  if (Array.isArray(fm.sources)) {
    fm.sources.forEach((s: unknown, i) => {
      if (isPlainObject(s)) check(s.last_modified, `sources[${i}].last_modified`);
    });
  }
}

export function reportDuplicateHeadings(blocks: MdBlocks, file: string, issues: IssueList): void {
  const seen = new Set<string>();
  const reported = new Set<string>();
  for (const h of blocks.headings) {
    if (seen.has(h.text) && !reported.has(h.text)) {
      reported.add(h.text);
      issues.warn(
        "duplicate-heading",
        file,
        `heading '${h.text}' appears more than once; a section locus uses the first`,
      );
    }
    seen.add(h.text);
  }
}

export function nonEmptyString(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s === "" ? undefined : s;
}

/** A list of strings; a single string is a one-element list. Other items are ignored. */
export function stringList(v: unknown): string[] {
  const items = typeof v === "string" ? [v] : Array.isArray(v) ? v : [];
  return items.flatMap((x: unknown) => {
    const s = nonEmptyString(x);
    return s === undefined ? [] : [s];
  });
}

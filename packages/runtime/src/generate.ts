// `silica generate`: builds concepts from declared sources. Each source is fetched once; the
// scanners propose facts; the pin function checks every proposal against the fetched text; the
// store writes the result (working tree only; no commit). Without `write` nothing is changed.

import { existsSync } from "node:fs";
import { basename, join, matchesGlob } from "node:path";
import {
  buildPin,
  type ChangeSet,
  canonicalValue,
  claimedText,
  conceptIdFor,
  conceptIdProblem,
  type DeclaredFact,
  extract,
  type Fact,
  type FactKey,
  type FactSpec,
  type FetchFailure,
  formatFactKey,
  type GenerateConfig,
  type GenerateSource,
  isPinCurrent,
  isSourcePermitted,
  type Listed,
  type Pin,
  PLACEHOLDER,
  recipeFor,
  type SourceRecipe,
  scannerForFile,
  wholeSeconds,
} from "@silica/core";
import {
  DEFAULT_MARKDOWN_OPTIONS,
  makefileScanner,
  markdownScanner,
  type ProposedFact,
  packageJsonScanner,
  type Skipped,
} from "@silica/scanners";
import { ChangeError, isBundlePath, RESERVED_FILES } from "@silica/store-okf";
import { mapLimited } from "./map-limited.ts";
import { fetchSource, type PinContext, writeChecked } from "./pin.ts";

export interface GenerateRequest {
  /** The configuration, already validated (`validateGenerateConfig`). */
  config: GenerateConfig;
  /** Store id; default: the first store. */
  store?: string;
  /** Write the concepts into the store's files. Without it nothing is changed. */
  write?: boolean;
  /** Who is named in `generated.by`; default `silica`. */
  generator?: string;
  /** Time limit for each fetch; default: the deployment's `deadlineMs`. */
  deadlineMs?: number;
}

/**
 * What happened to one fact:
 * - `created` / `updated`: new in the store, or its value, pin or entry changed;
 * - `unchanged`: the store already says exactly this;
 * - `placeholder`: the fact's place in the source is gone; the store now holds the placeholder;
 * - `kept`: the store has a fact with this id that says something else; it is left alone;
 * - `refused`: it could not be generated; `detail` says why.
 */
export type GenerateAction =
  | "created"
  | "updated"
  | "unchanged"
  | "placeholder"
  | "kept"
  | "refused";

export interface GeneratedFact {
  key: string;
  action: GenerateAction;
  detail: string;
  /** True when the fact is now in the store's files. */
  written: boolean;
}

export interface GeneratedConcept {
  concept: string;
  /** Where its source is: the resource a reader can follow. */
  source: string;
  /** True when the concept's file does not exist yet. */
  created: boolean;
  facts: GeneratedFact[];
  /** What the scanners saw and left out. */
  skipped: Skipped[];
}

/** A source (or file of a source) that produced no concept. */
export interface GenerateProblem {
  source: string;
  detail: string;
}

export interface GenerateReport {
  store: string;
  storeRevision: string;
  write: boolean;
  /** True when there is no problem and no refused fact. */
  ok: boolean;
  concepts: GeneratedConcept[];
  problems: GenerateProblem[];
  /** Bundle-relative files written (or, without `write`, that would be). */
  files: string[];
}

/** One document to turn into one concept. */
interface Target {
  source: GenerateSource;
  recipe: SourceRecipe;
  /** Path the placeholders in the concept id are filled from. */
  rel: string;
  concept: string;
}

interface Pending {
  change: ChangeSet;
  result: GeneratedFact;
}

/** The resource a reader follows to the source: a path, or the page that shows the file. */
export function resourceOf(recipe: SourceRecipe): string {
  switch (recipe.kind) {
    case "file":
      return recipe.path;
    case "http":
      return recipe.url;
    case "git":
      return `${recipe.repo.replace(/(?:\.git)?\/?$/, "")}/blob/${recipe.ref ?? "HEAD"}/${recipe.path.split("/").map(encodeURIComponent).join("/")}`;
    case "attested":
      return "attested";
  }
}

function label(recipe: SourceRecipe): string {
  return recipe.kind === "git" ? `${recipe.repo} ${recipe.path}` : resourceOf(recipe);
}

function titleOf(recipe: SourceRecipe): string {
  const name = basename(recipe.kind === "http" ? new URL(recipe.url).pathname : resourceOf(recipe));
  return name === "" ? resourceOf(recipe) : name;
}

/** Builds (and with `write`, writes) the concepts the configuration describes. */
export async function generate(ctx: PinContext, request: GenerateRequest): Promise<GenerateReport> {
  if (request.write && ctx.managed) {
    throw new Error(
      `Store ${ctx.storeId} is a managed clone that is refreshed from its remote, so it is not written to. Add a working copy with 'silica store add <id> --path <directory>' and generate there.`,
    );
  }
  const ms = request.deadlineMs ?? ctx.deadlineMs;
  const problems: GenerateProblem[] = [];
  const targets = await expand(ctx, request.config, ms, problems);

  // One fetch per target.
  const fetched = await mapLimited(targets, ctx.concurrency, (t) => fetchSource(ctx, t.recipe, ms));
  const snapshot = await ctx.okf.snapshot();
  const now = ctx.clock.now();
  const byConcept = new Map<string, Fact[]>();
  for (const f of snapshot.listFacts()) {
    const list = byConcept.get(f.concept);
    if (list) list.push(f);
    else byConcept.set(f.concept, [f]);
  }
  const concepts: GeneratedConcept[] = [];
  const pending: Pending[][] = [];
  const claimed = new Map<string, string>();

  targets.forEach((target, i) => {
    const got = fetched[i];
    if (got === undefined || !got.ok) {
      problems.push({
        source: label(target.recipe),
        detail: got === undefined ? "not fetched" : got.detail,
      });
      return;
    }
    const earlier = claimed.get(target.concept);
    if (earlier !== undefined) {
      problems.push({
        source: label(target.recipe),
        detail: `The concept ${target.concept} is already made from ${earlier}.`,
      });
      return;
    }
    claimed.set(target.concept, label(target.recipe));
    const made = conceptOf(
      ctx,
      request,
      target,
      got.fetched,
      snapshot.getFact,
      (c) => byConcept.get(c) ?? [],
      now,
    );
    concepts.push(made.concept);
    pending.push(made.pending);
  });

  // The store must accept every change; one it refuses leaves its fact refused.
  const accepted: Pending[] = [];
  for (const [i, list] of pending.entries()) {
    const ok = await acceptable(ctx, list);
    const lead = ok[0];
    // The log entry goes on the first change the store accepts, so a refusal cannot lose it.
    if (lead !== undefined && ctx.store.config.write.log) {
      const made = lead.change.op === "create-concept";
      const c = concepts[i] as GeneratedConcept;
      lead.change.log = {
        kind: made ? "Creation" : "Update",
        text: `${made ? "Generated" : "Regenerated"} ${c.concept} from ${c.source}.`,
      };
    }
    accepted.push(...ok);
  }
  const edits =
    accepted.length > 0 ? await ctx.okf.applyChanges(accepted.map((c) => c.change)) : [];
  const files: string[] = [];
  for (const edit of edits) {
    if (request.write) {
      try {
        await writeChecked(join(ctx.root, edit.path), edit.previous, edit.next);
      } catch (e) {
        const done = files.length > 0 ? ` Already written: ${files.join(", ")}.` : "";
        throw new Error(`${e instanceof Error ? e.message : String(e)}${done}`);
      }
    }
    files.push(edit.path);
  }
  if (request.write) for (const c of accepted) c.result.written = true;
  return {
    store: ctx.storeId,
    storeRevision: files.length > 0 && request.write ? await ctx.okf.revision() : snapshot.revision,
    write: request.write === true,
    ok:
      problems.length === 0 && concepts.every((c) => c.facts.every((f) => f.action !== "refused")),
    concepts,
    problems,
    files,
  };
}

// --- Sources → documents ----------------------------------------------------------------------

async function expand(
  ctx: PinContext,
  config: GenerateConfig,
  ms: number,
  problems: GenerateProblem[],
): Promise<Target[]> {
  const targets: Target[] = [];
  for (const source of config.sources) {
    const from = source.from;
    if (!("glob" in from)) {
      const recipe = recipeFor(from);
      const rel = recipe.kind === "file" || recipe.kind === "git" ? recipe.path : titleOf(recipe);
      targets.push({ source, recipe, rel, concept: conceptIdFor(source.concept, rel) });
      continue;
    }
    const head = recipeFor(from, ".");
    const dir: SourceRecipe =
      head.kind === "file"
        ? { kind: "file", path: from.dir }
        : { ...(head as Extract<SourceRecipe, { kind: "git" }>), path: from.dir };
    const listed = await list(ctx, dir, ms);
    if (!("paths" in listed)) {
      problems.push({ source: label(dir), detail: listed.detail });
      continue;
    }
    const matching = listed.paths.filter((p) => matchesGlob(p, from.glob));
    if (listed.truncated) {
      problems.push({
        source: label(dir),
        detail: "The directory holds more files than are listed, so some may be missing.",
      });
    }
    if (matching.length === 0) {
      problems.push({ source: label(dir), detail: `No file matches ${from.glob}.` });
    }
    for (const rel of matching) {
      targets.push({
        source,
        recipe: recipeFor(from, rel),
        rel,
        concept: conceptIdFor(source.concept, rel),
      });
    }
  }
  return targets.filter((t) => {
    const problem = conceptProblem(ctx, t.concept);
    if (problem !== undefined) {
      problems.push({ source: label(t.recipe), detail: `The concept id ${t.concept} ${problem}.` });
    }
    return problem === undefined;
  });
}

/** Why a concept id cannot be written, or undefined. */
function conceptProblem(ctx: PinContext, concept: string): string | undefined {
  const invalid = conceptIdProblem(concept);
  if (invalid !== undefined) return invalid;
  if (RESERVED_FILES.has(`${concept.split("/").at(-1)}.md`)) {
    return "is a reserved file name (index, log)";
  }
  if (!isBundlePath(`${concept}.md`, ctx.store.config.exclude)) {
    return "would not be part of the store (a hidden directory, or excluded)";
  }
  return undefined;
}

async function list(
  ctx: PinContext,
  dir: SourceRecipe,
  ms: number,
): Promise<Listed | { detail: string }> {
  if (dir.kind === "attested" || dir.kind === "http") {
    return { detail: `A ${dir.kind} source has no files to list.` };
  }
  if (!isSourcePermitted(dir, ctx.store.config.sources.allow, ctx.egress)) {
    return { detail: "The source is not on the allowlist, so it was not listed." };
  }
  const fetcher = ctx.store.fetchers[dir.kind];
  if (fetcher?.list === undefined) {
    return { detail: `No fetcher can list ${dir.kind} sources.` };
  }
  let result: Listed | FetchFailure;
  try {
    result = await fetcher.list(dir, { deadline: { expiresAt: ctx.clock.now().getTime() + ms } });
  } catch (e) {
    return { detail: e instanceof Error ? e.message : "the listing failed" };
  }
  return result.ok
    ? result
    : { detail: `The directory could not be listed (${result.reason}): ${result.detail}` };
}

// --- One document → one concept -----------------------------------------------------------------

function conceptOf(
  ctx: PinContext,
  request: GenerateRequest,
  target: Target,
  fetched: { rev: string; text: string },
  getFact: (key: FactKey) => Fact | undefined,
  listFacts: (concept: string) => Fact[],
  now: Date,
): { concept: GeneratedConcept; pending: Pending[] } {
  const { source, recipe } = target;
  const resource = resourceOf(recipe);
  const exists = existsSync(join(ctx.root, `${target.concept}.md`));
  const options = {
    allowRegex: ctx.store.config.sources.allowRegexExtractor,
    parseYaml: ctx.parseYaml,
  };

  // What the scanners propose, then the declared facts; an id is taken once.
  const skipped: Skipped[] = [];
  const proposed: ProposedFact[] = source.facts.map(declared);
  let scanTitle: string | undefined;
  const location = recipe.kind === "http" ? new URL(recipe.url).pathname : resourceOf(recipe);
  for (const name of source.scanners ?? [scannerForFile(location)]) {
    const scanned =
      name === "markdown"
        ? markdownScanner.scan(fetched.text, {
            codeblocks: source.codeblocks ?? DEFAULT_MARKDOWN_OPTIONS.codeblocks,
          })
        : name === "package-json"
          ? packageJsonScanner.scan(fetched.text, {})
          : makefileScanner.scan(fetched.text, { allowRegex: options.allowRegex });
    scanTitle ??= scanned.title;
    skipped.push(...scanned.skipped);
    for (const fact of scanned.facts) {
      if (proposed.some((p) => p.id === fact.id)) {
        skipped.push({ what: fact.id, reason: "another fact of this source has this id" });
      } else proposed.push(fact);
    }
  }
  const title = source.title ?? scanTitle ?? titleOf(recipe).replace(/\.[^.]*$/, "");
  const sourceRef = {
    id: source.sourceId,
    resource,
    title: titleOf(recipe),
    recipe,
  };
  const concept: GeneratedConcept = {
    concept: target.concept,
    source: resource,
    created: !exists,
    facts: [],
    skipped,
  };
  const pending: Pending[] = [];
  let first = true;
  for (const p of proposed) {
    const key = formatFactKey(target.concept, p.id);
    const refuse = (detail: string): void => {
      concept.facts.push({ key, action: "refused", detail, written: false });
    };
    const value = extract(p.extract, fetched.text, options);
    if (!value.ok) {
      refuse(`The source region could not be extracted (${value.code}).`);
      continue;
    }
    const candidate: Fact = {
      key,
      concept: target.concept,
      id: p.id,
      title,
      at: p.at,
      state: "present",
      value: value.value,
      sourceId: source.sourceId,
      source: recipe,
      mode: "derived",
      extract: p.extract,
    };
    const built = buildPin({
      fact: candidate,
      rev: fetched.rev,
      text: fetched.text,
      now,
      extractOptions: options,
    });
    if (!built.ok) {
      refuse(`It does not read back from its own source: ${built.detail}`);
      continue;
    }
    const existing = getFact(key);
    if (existing !== undefined && !sameEntry(existing, candidate)) {
      concept.facts.push({
        key,
        action: "kept",
        detail:
          "The store has a fact with this id that names another place, source or extractor, so it was left alone.",
        written: false,
      });
      continue;
    }
    // An up-to-date pin is kept as it is, so a second run leaves no diff.
    const pin: Pin | undefined = !request.config.pin
      ? undefined
      : existing?.pin !== undefined && isPinCurrent(existing.pin, built.pin)
        ? existing.pin
        : built.pin;
    const spec: FactSpec = {
      id: p.id,
      at: p.at,
      source: source.sourceId,
      mode: "derived",
      extract: p.extract,
      ...(pin !== undefined ? { pin } : {}),
    };
    const unchanged =
      existing !== undefined &&
      existing.state === "present" &&
      claimedText(existing.value ?? "") === claimedText(value.value) &&
      (pin === undefined || isPinCurrent(existing.pin, pin));
    const result: GeneratedFact = {
      key,
      action: unchanged ? "unchanged" : existing === undefined ? "created" : "updated",
      detail: unchanged
        ? "The store already says this."
        : existing === undefined
          ? "A new fact."
          : "The value or pin in the store is replaced.",
      written: false,
    };
    concept.facts.push(result);
    if (unchanged) continue;
    const makes = !exists && first;
    const change: ChangeSet = {
      store: ctx.storeId,
      concept: target.concept,
      op: makes ? "create-concept" : existing === undefined ? "create-fact" : "update-fact",
      fact: spec,
      value: value.value,
      source: sourceRef,
      ...(makes
        ? {
            newConcept: {
              type: source.type,
              title,
              ...(source.description !== undefined ? { description: source.description } : {}),
            },
          }
        : {}),
      stamp: {
        by: request.generator ?? "silica",
        at: wholeSeconds(now),
        verified: true,
        ...(makes ? { generated: true } : {}),
      },
    };
    first = false;
    pending.push({ change, result });
  }
  // A fact of this source whose region is gone from it is set to the placeholder, not deleted.
  const proposedIds = new Set(proposed.map((p) => p.id));
  // A scanner that found nothing in the document (wrong kind of text) is no proof of removal.
  const unreadable = proposed.length === 0 && skipped.length > 0;
  for (const old of unreadable ? [] : listFacts(target.concept)) {
    if (
      proposedIds.has(old.id) ||
      old.mode !== "derived" ||
      old.sourceId !== source.sourceId ||
      old.extract === undefined ||
      old.state === "placeholder"
    ) {
      continue;
    }
    const gone = extract(old.extract, fetched.text, options);
    if (gone.ok || gone.code !== "not-found") continue;
    const result: GeneratedFact = {
      key: old.key,
      action: "placeholder",
      detail: "Its place in the source is gone, so the fact is set to the placeholder.",
      written: false,
    };
    concept.facts.push(result);
    pending.push({
      change: {
        store: ctx.storeId,
        concept: target.concept,
        op: "update-fact",
        fact: {
          id: old.id,
          at: old.at,
          ...(old.sourceId !== undefined ? { source: old.sourceId } : {}),
          mode: "derived",
          extract: old.extract,
        },
        value: PLACEHOLDER,
        stamp: { by: request.generator ?? "silica", at: wholeSeconds(now) },
      },
      result,
    });
  }
  return { concept, pending };
}

function declared(fact: DeclaredFact): ProposedFact {
  return { id: fact.id, at: fact.at, extract: fact.extract };
}

/** Whether the fact in the store is the one generation would write: same place, source, extractor. */
function sameEntry(existing: Fact, wanted: Fact): boolean {
  return (
    (existing.mode === undefined || existing.mode === "derived") &&
    existing.sourceId === wanted.sourceId &&
    canonicalValue(existing.at) === canonicalValue(wanted.at) &&
    canonicalValue(existing.extract) === canonicalValue(wanted.extract) &&
    canonicalValue(existing.source) === canonicalValue(wanted.source)
  );
}

/** The changes of one concept the store can write; a refused change leaves its fact refused. */
async function acceptable(ctx: PinContext, changes: Pending[]): Promise<Pending[]> {
  try {
    await ctx.okf.applyChanges(changes.map((c) => c.change));
    return changes;
  } catch (e) {
    if (!(e instanceof ChangeError)) throw e;
  }
  const accepted: Pending[] = [];
  for (const c of changes) {
    // A later change in the concept depends on the one that creates it.
    try {
      await ctx.okf.applyChanges([...accepted, c].map((a) => a.change));
      accepted.push(c);
    } catch (e) {
      if (!(e instanceof ChangeError)) throw e;
      c.result.action = "refused";
      c.result.detail = `It could not be written: ${e.message}`;
    }
  }
  return accepted;
}

// `silica pin`: compute the pin of facts from their sources and, on request, write the pins into
// the store's files (working tree only; no commit).

import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type AllowRule,
  buildPin,
  type ChangeSet,
  type Clock,
  type Fact,
  type Fetched,
  type FetchFailure,
  factFingerprint,
  isPinCurrent,
  isSourcePermitted,
  type LookupStore,
  type Pin,
  type PinRefusal,
  type PinTermCheck,
  type SourceRecipe,
} from "@castellotti/core";
import { type BundleStore, ChangeError } from "@castellotti/store-okf";
import { mapLimited } from "./map-limited.ts";

/** What `pin` was asked to do. */
export interface PinRequest {
  /** Fact keys, or `all` for every fact that names a verification mode. */
  facts: readonly string[] | "all";
  /** Store id; default: the first store. */
  store?: string;
  /** Pin `derived` facts too. Without it they are only compared with their source. */
  derived?: boolean;
  /** Write the pins into the store's files. Without it nothing is changed. */
  write?: boolean;
  /** Time limit for each fetch; default: the deployment's `deadlineMs`. */
  deadlineMs?: number;
}

/**
 * What happened to one fact:
 * - `set`: a new or out-of-date pin (written when asked to write);
 * - `current`: the fact already has this pin; nothing to change;
 * - `compared`: a `derived` fact, not pinned without `derived`; `matches` says whether it still
 *   equals its source;
 * - `skipped`: nothing to pin, and nothing was asked of this fact in particular (`all`);
 * - `refused`: it could not be pinned; `reason` says why.
 */
export type PinAction = "set" | "current" | "compared" | "skipped" | "refused";

export type PinFailure = PinRefusal | "source-not-allowed" | "source-unreachable" | "cannot-write";

export interface PinnedFact {
  key: string;
  action: PinAction;
  mode?: Fact["mode"];
  /** One plain sentence. */
  detail: string;
  reason?: PinFailure;
  /** The pin, for `set` and `current`. */
  pin?: Pin;
  termCheck?: PinTermCheck;
  /** For `compared`: whether the fact equals its source region. */
  matches?: boolean;
  /** True when the pin is now in the store's files. */
  written: boolean;
}

export interface PinReport {
  store: string;
  storeRevision: string;
  /** Whether `write` was on. */
  write: boolean;
  /** True when no fact was refused and every requested key exists. */
  ok: boolean;
  facts: PinnedFact[];
  /** Requested keys the store does not have. */
  unknown: string[];
  /** Bundle-relative files written. */
  files: string[];
}

export interface PinContext {
  storeId: string;
  root: string;
  /** A managed clone: refreshed from its remote, so not a place to write. */
  managed: boolean;
  okf: BundleStore;
  store: LookupStore;
  egress: readonly AllowRule[] | undefined;
  clock: Clock;
  parseYaml: (text: string) => unknown;
  deadlineMs: number;
  concurrency: number;
}

/** A pinned fact whose pin is missing is served unverified; its entry still says what to pin. */
function effective(fact: Fact): Fact {
  if (fact.unpinned === undefined) return fact;
  const { unpinned, ...rest } = fact;
  return { ...rest, ...unpinned };
}

type Region = { ok: true; fetched: Fetched } | { ok: false; reason: PinFailure; detail: string };

/** A pin waiting to be written, with the report entry it belongs to. */
type Pending = { change: ChangeSet; result: PinnedFact };

function sourceKey(recipe: SourceRecipe): string {
  return JSON.stringify(recipe);
}

/** Computes (and with `write`, writes) the pins of the requested facts. */
export async function pinFacts(ctx: PinContext, request: PinRequest): Promise<PinReport> {
  if (request.write && ctx.managed) {
    throw new Error(
      `Store ${ctx.storeId} is a managed clone that is refreshed from its remote, so it is not written to. Add a working copy with 'silica store add <id> --path <directory>' and pin there.`,
    );
  }
  const snapshot = await ctx.okf.snapshot();
  const all = snapshot.listFacts();
  const byKey = new Map(all.map((f) => [f.key as string, f]));
  const unknown: string[] = [];
  let facts: Fact[];
  if (request.facts === "all") facts = all.filter((f) => f.mode !== undefined || f.unpinned);
  else {
    facts = [];
    for (const key of new Set(request.facts)) {
      const fact = byKey.get(key);
      if (fact) facts.push(fact);
      else unknown.push(key);
    }
  }
  const explicit = request.facts !== "all";

  // One fetch per distinct source, however many facts cite it.
  const fetching = new Map<string, Promise<Region>>();
  const region = (recipe: SourceRecipe): Promise<Region> => {
    const key = sourceKey(recipe);
    let pending = fetching.get(key);
    if (pending === undefined) {
      pending = fetchSource(ctx, recipe, request.deadlineMs ?? ctx.deadlineMs);
      fetching.set(key, pending);
    }
    return pending;
  };

  const results = await mapLimited(facts, ctx.concurrency, (fact) =>
    pinOne(ctx, fact, request, explicit, region),
  );
  const changes: Pending[] = [];
  results.forEach((r, i) => {
    const fact = effective(facts[i] as Fact);
    if (r.action === "set" && r.pin !== undefined && request.write) {
      changes.push({ change: changeFor(ctx, fact, r.pin), result: r });
    }
  });

  const files: string[] = [];
  if (changes.length > 0) {
    const accepted = await acceptable(ctx, changes);
    const edits =
      accepted.length > 0 ? await ctx.okf.applyChanges(accepted.map((c) => c.change)) : [];
    for (const edit of edits) {
      try {
        await writeChecked(join(ctx.root, edit.path), edit.previous, edit.next);
      } catch (e) {
        const done = files.length > 0 ? ` Already written: ${files.join(", ")}.` : "";
        throw new Error(`${e instanceof Error ? e.message : String(e)}${done}`);
      }
      files.push(edit.path);
    }
    for (const c of accepted) c.result.written = true;
    await confirmWritten(ctx, results);
  }
  return {
    store: ctx.storeId,
    storeRevision: files.length > 0 ? await ctx.okf.revision() : snapshot.revision,
    write: request.write === true,
    ok: unknown.length === 0 && results.every((r) => r.action !== "refused"),
    facts: results,
    unknown,
    files,
  };
}

export async function fetchSource(
  ctx: PinContext,
  recipe: SourceRecipe,
  ms: number,
): Promise<Region> {
  if (recipe.kind === "attested") {
    return {
      ok: false,
      reason: "no-source",
      detail: "The source is attested, so it cannot be fetched.",
    };
  }
  if (!isSourcePermitted(recipe, ctx.store.config.sources.allow, ctx.egress)) {
    return {
      ok: false,
      reason: "source-not-allowed",
      detail: "The source is not on the allowlist, so it was not fetched.",
    };
  }
  const fetcher = ctx.store.fetchers[recipe.kind];
  if (fetcher === undefined) {
    return {
      ok: false,
      reason: "source-unreachable",
      detail: `No fetcher is available for ${recipe.kind} sources.`,
    };
  }
  let result: Fetched | FetchFailure;
  try {
    result = await fetcher.fetch(recipe, {
      deadline: { expiresAt: ctx.clock.now().getTime() + ms },
    });
  } catch (e) {
    return {
      ok: false,
      reason: "source-unreachable",
      detail: e instanceof Error ? e.message : "the fetcher failed",
    };
  }
  if (!result.ok) {
    return {
      ok: false,
      reason: result.reason === "not-allowed" ? "source-not-allowed" : "source-unreachable",
      detail: `The source could not be read (${result.reason}): ${result.detail}`,
    };
  }
  return { ok: true, fetched: result };
}

async function pinOne(
  ctx: PinContext,
  served: Fact,
  request: PinRequest,
  explicit: boolean,
  region: (recipe: SourceRecipe) => Promise<Region>,
): Promise<PinnedFact> {
  const fact = effective(served);
  const base = {
    key: fact.key as string,
    ...(fact.mode ? { mode: fact.mode } : {}),
    written: false,
  };
  // What cannot be pinned by nature is skipped under `all` and refused when named.
  const nothing = (reason: PinFailure, detail: string): PinnedFact => ({
    ...base,
    action: explicit ? "refused" : "skipped",
    reason,
    detail,
  });
  if (fact.state !== "present") {
    return nothing(
      "no-value",
      `The fact ${fact.state === "placeholder" ? "is a placeholder" : "does not exist"}, so there is nothing to pin.`,
    );
  }
  if (fact.mode === "attested") {
    return nothing(
      "attested",
      "An attested fact is not checked against a source, so it has no pin.",
    );
  }
  if (fact.mode === undefined) return nothing("no-mode", "The fact names no verification mode.");
  if (fact.source === undefined || fact.source.kind === "attested") {
    return {
      ...base,
      action: "refused",
      reason: "no-source",
      detail: "The fact names no source recipe it could be pinned to.",
    };
  }
  const got = await region(fact.source);
  if (!got.ok) return { ...base, action: "refused", reason: got.reason, detail: got.detail };

  const built = buildPin({
    fact,
    rev: got.fetched.rev,
    text: got.fetched.text,
    now: ctx.clock.now(),
    extractOptions: {
      allowRegex: ctx.store.config.sources.allowRegexExtractor,
      parseYaml: ctx.parseYaml,
    },
  });
  if (fact.mode === "derived" && request.derived !== true) {
    // Compared, not pinned: a derived fact is checked against its source on every lookup anyway.
    if (built.ok || built.reason === "differs") {
      return {
        ...base,
        action: "compared",
        matches: built.ok,
        detail: built.ok
          ? "The fact equals its source text. A derived fact is pinned only with --derived."
          : "The fact no longer equals its source text: it has drifted.",
      };
    }
  }
  if (!built.ok) {
    return {
      ...base,
      action: "refused",
      reason: built.reason,
      detail: built.detail,
      ...(built.termCheck ? { termCheck: built.termCheck } : {}),
    };
  }
  const termCheck = built.termCheck ? { termCheck: built.termCheck } : {};
  if (isPinCurrent(fact.pin, built.pin)) {
    return {
      ...base,
      action: "current",
      pin: fact.pin as Pin,
      detail: "The pin is up to date.",
      ...termCheck,
    };
  }
  return {
    ...base,
    action: "set",
    pin: built.pin,
    detail: fact.pin ? "The pin is out of date and is replaced." : "The fact has no pin yet.",
    ...termCheck,
  };
}

/**
 * The changes the store can write. A change it refuses leaves its fact refused, with the reason,
 * and does not stop the others.
 */
async function acceptable(ctx: PinContext, changes: Pending[]): Promise<Pending[]> {
  try {
    await ctx.okf.applyChanges(changes.map((c) => c.change));
    return changes;
  } catch (e) {
    if (!(e instanceof ChangeError)) throw e;
  }
  const accepted: Pending[] = [];
  for (const c of changes) {
    try {
      await ctx.okf.applyChanges([...accepted, c].map((a) => a.change));
      accepted.push(c);
    } catch (e) {
      if (!(e instanceof ChangeError)) throw e;
      c.result.action = "refused";
      c.result.reason = "cannot-write";
      c.result.detail = `The pin could not be written: ${e.message}`;
    }
  }
  return accepted;
}

/** The change that records a pin: the fact entry with its new pin, and the value as it stands. */
function changeFor(ctx: PinContext, fact: Fact, pin: Pin): ChangeSet {
  const at = ctx.clock.now().toISOString();
  return {
    store: ctx.storeId,
    concept: fact.concept,
    op: "update-fact",
    fact: {
      id: fact.id,
      at: fact.at,
      ...(fact.sourceId !== undefined ? { source: fact.sourceId } : {}),
      ...(fact.mode !== undefined ? { mode: fact.mode } : {}),
      ...(fact.extract !== undefined ? { extract: fact.extract } : {}),
      pin,
    },
    value: fact.value as string,
    // The date of the log entry; neither `generated` nor `verified` is touched.
    ...(ctx.store.config.write.log
      ? {
          stamp: { by: "process:silica", at },
          log: { kind: "Update" as const, text: `Pinned ${fact.key}.` },
        }
      : {}),
  };
}

/** Writes a file only if it still holds what the edit was computed from. */
export async function writeChecked(
  path: string,
  previous: string | null,
  next: string,
): Promise<void> {
  let current: string | null = null;
  try {
    current = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (current !== previous)
    throw new Error(`${path} changed while it was being edited; run again.`);
  let mode: number | undefined;
  try {
    mode = (await stat(path)).mode;
  } catch {
    // A new file.
  }
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.silica-${process.pid}.tmp`;
  try {
    await writeFile(temp, next, mode === undefined ? {} : { mode });
    await rename(temp, path);
  } catch (e) {
    await rm(temp, { force: true });
    throw e;
  }
}

/** After writing, every pin set must be one that holds for the fact as it now reads. */
async function confirmWritten(ctx: PinContext, results: readonly PinnedFact[]): Promise<void> {
  const snapshot = await ctx.okf.snapshot();
  for (const r of results) {
    if (r.action !== "set" || r.pin === undefined) continue;
    const fact = snapshot.getFact(r.key as Fact["key"]);
    const now = fact === undefined ? undefined : factFingerprint(fact);
    if (fact?.pin?.fact !== r.pin.fact || now !== r.pin.fact) {
      throw new Error(`The pin written for ${r.key} does not read back as a pin that holds.`);
    }
  }
}

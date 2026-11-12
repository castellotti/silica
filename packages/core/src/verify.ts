// The verifier: one fact in, one verdict out (the ladder of C.4). Fails closed: anything
// unexpected yields `unverified`, never a verified level.

import { isSourcePermitted } from "./allow.ts";
import type { AllowRule, StoreConfig } from "./config.ts";
import { type ExtractOptions, extract } from "./extract.ts";
import { stripFootnotes } from "./markdown.ts";
import type { Fact, Level, Problem, SourceRecipe, Verdict } from "./model.ts";
import { VERIFIED_LEVELS } from "./model.ts";
import { contentHash, normalise } from "./normalise.ts";
import type { Clock, Deadline, Fetcher, FetchFailure, StateStore } from "./ports.ts";
import { checkTerms, TERM_CHECK_CAVEAT } from "./terms.ts";
import { validateVerdict } from "./validate/model.ts";

export type FetchedKind = Fetcher["kind"];

export interface VerifyDeps {
  /** Store id, for the verdict cache. */
  store: string;
  /** Store revision the fact was read at; cached verdicts are keyed by it. */
  storeRevision: string;
  /** The store's `sources` settings. */
  sources: Pick<StoreConfig["sources"], "allow" | "maxAge" | "allowRegexExtractor">;
  /** The deployment's `egress.allow`; absent means no deployment-level bound. */
  egress?: readonly AllowRule[];
  /** One fetcher per source kind. A kind without a fetcher is unverifiable, never exempt. */
  fetchers: Partial<Record<FetchedKind, Fetcher>>;
  /** Verdict cache. Without it nothing is cached. */
  state?: Pick<StateStore, "getVerdict" | "putVerdict">;
  clock: Clock;
  /** YAML parser for `json-pointer` extraction (see {@link ExtractOptions.parseYaml}). */
  parseYaml?: (text: string) => unknown;
}

/** Problems that are not cached: they may clear on the next call. */
const TRANSIENT: ReadonlySet<Problem> = new Set(["source-unreachable", "deadline"]);

/** Most missing terms named in a detail sentence. */
const DETAIL_TERMS = 5;

class DeadlineReached extends Error {}

/**
 * Checks one fact against its source (C.4). Never throws. Fetchers get the deadline and should
 * stop at it; the verifier also checks it after every step and answers `unverified / deadline`
 * once it has passed.
 */
export async function verifyFact(
  fact: Fact,
  deps: VerifyDeps,
  deadline: Deadline,
): Promise<Verdict> {
  let checkedAt: string;
  try {
    checkedAt = now(deps.clock).toISOString();
  } catch {
    // No usable clock: no verdict can be dated or bounded. Report with the epoch, fail closed.
    return unverified(
      new Date(0).toISOString(),
      "deadline",
      "The clock could not be read, so nothing was checked.",
    );
  }
  try {
    return await ladder(fact, deps, deadline, checkedAt);
  } catch (e) {
    if (e instanceof DeadlineReached) {
      return unverified(
        checkedAt,
        "deadline",
        "The time limit was reached before the source was checked.",
        sourceOf(fact),
      );
    }
    return unverified(
      checkedAt,
      "source-unreachable",
      "The check stopped on an unexpected error, so nothing was verified.",
      sourceOf(fact),
    );
  }
}

async function ladder(
  fact: Fact,
  deps: VerifyDeps,
  deadline: Deadline,
  checkedAt: string,
): Promise<Verdict> {
  const at = () => checkedAt;
  const step = () => {
    if (!(now(deps.clock).getTime() < deadline.expiresAt)) throw new DeadlineReached();
  };
  step();

  // 0. Only a present value can be checked.
  if (fact.state !== "present" || fact.value === undefined) {
    const what = fact.state === "placeholder" ? "is a placeholder" : "does not exist";
    return unverified(
      at(),
      "not-covered",
      `This fact ${what} in the store, so there is nothing to check.`,
    );
  }
  const recipe = fact.source;
  const source = sourceOf(fact);

  // 1. No source recipe.
  if (!recipe) {
    return unverified(
      at(),
      "no-source",
      "This fact names no source recipe, so it cannot be checked.",
    );
  }

  // 2. Attested: no fetch.
  if (fact.mode === "attested") {
    const expires = fact.attest ? Date.parse(fact.attest.expires) : Number.NaN;
    if (Number.isFinite(expires) && now(deps.clock).getTime() < expires) {
      return verdict(
        at(),
        "attested",
        undefined,
        `A person attested this fact until ${fact.attest?.expires}; it was not checked against a source.`,
        source,
      );
    }
    return unverified(
      at(),
      "expired",
      "The attestation for this fact has expired or is missing, and it was not checked against a source.",
      source,
    );
  }
  if (recipe.kind === "attested") {
    return unverified(
      at(),
      "no-source",
      "The source is attested, but the fact is not in attested mode, so it cannot be fetched.",
      source,
    );
  }
  if (fact.mode !== "derived" && fact.mode !== "pinned") {
    return unverified(
      at(),
      "no-source",
      "This fact has no verification mode, so it was not checked.",
      source,
    );
  }

  // 3. Allowlist.
  if (!isSourcePermitted(recipe, deps.sources.allow, deps.egress)) {
    return unverified(
      at(),
      "source-not-allowed",
      "The source is not on the allowlist, so it was not fetched.",
      source,
    );
  }

  // 4. Cache.
  const cached = await readCache(fact, recipe, deps);
  step();
  if (cached) return cached;

  const result = await check(fact, fact.value, recipe, deps, deadline, at, step);
  if (!(result.problem && TRANSIENT.has(result.problem))) {
    await writeCache(fact, deps, result, checkedAt);
  }
  return result;
}

async function check(
  fact: Fact,
  value: string,
  recipe: Exclude<SourceRecipe, { kind: "attested" }>,
  deps: VerifyDeps,
  deadline: Deadline,
  at: () => string,
  step: () => void,
): Promise<Verdict> {
  const fetcher = deps.fetchers[recipe.kind];
  const base = sourceOf(fact);
  if (!fetcher || fetcher.kind !== recipe.kind) {
    return unverified(
      at(),
      "source-unreachable",
      `No fetcher is available for ${recipe.kind} sources, so the source was not read.`,
      base,
    );
  }
  if (!fact.extract) {
    return unverified(
      at(),
      "extract-failed",
      "This fact names no extractor, so the source region is unknown.",
      base,
    );
  }
  const ctx = { deadline };
  const stripped = stripFootnotes(value);

  // 5. Probe: an unmoved revision means the source has not changed since the pin.
  const pin = fact.pin;
  if (pin?.rev !== undefined) {
    const probed = await guard(() => fetcher.probe(recipe, ctx));
    step();
    if (!probed.ok) return fetchFailed(probed, at(), base);
    // A derived fact must also still hold the pinned text: a hand edit with an unmoved source
    // must not pass as unchanged.
    const valueIntact = fact.mode === "pinned" || contentHash(stripped) === pin.sha256;
    if (probed.rev === pin.rev && valueIntact) {
      return verdict(
        at(),
        "unchanged",
        undefined,
        `The source has not changed since it was pinned at revision ${short(pin.rev)}; it was not re-read.`,
        withRev(base, probed.rev),
      );
    }
  }

  // 6. Fetch, extract, normalise, hash.
  const fetched = await guard(() => fetcher.fetch(recipe, ctx));
  step();
  if (!fetched.ok) return fetchFailed(fetched, at(), base);
  const source = withRev(base, fetched.rev);
  const options: ExtractOptions = { allowRegex: deps.sources.allowRegexExtractor };
  if (deps.parseYaml) options.parseYaml = deps.parseYaml;
  const extracted = extract(fact.extract, fetched.text, options);
  if (!extracted.ok) {
    return unverified(
      at(),
      "extract-failed",
      `The source region could not be extracted (${extracted.code}): ${extracted.message}.`,
      source,
    );
  }
  const region = normalise(extracted.value);

  if (fact.mode === "derived") {
    if (normalise(stripped) === region) {
      return verdict(
        at(),
        "re-derived",
        undefined,
        "The fact matches the current source text exactly; whether the source itself is correct was not checked.",
        source,
      );
    }
    const v = unverified(
      at(),
      "drifted",
      "The source text no longer matches this fact; the live value is attached.",
      source,
    );
    v.liveValue = region;
    return v;
  }

  // Pinned.
  if (pin && contentHash(region) === pin.sha256) {
    return verdict(
      at(),
      "unchanged",
      undefined,
      "The source region is identical to the pinned copy although the revision moved; the wording of this fact was checked when it was pinned, not now.",
      source,
    );
  }
  const terms = checkTerms(stripped, region);
  if (terms.terms.length === 0) {
    return unverified(
      at(),
      "stale",
      "The source changed since this fact was pinned, and the fact has no checkable terms, so nothing was checked.",
      source,
    );
  }
  if (terms.truncated) {
    const v = unverified(
      at(),
      "stale",
      "The source changed since this fact was pinned, and the term check could not examine the whole fact, so it does not count.",
      source,
    );
    if (terms.missing.length > 0) v.missingTerms = terms.missing;
    return v;
  }
  if (terms.missing.length > 0) {
    const named = terms.missing.slice(0, DETAIL_TERMS).join(", ");
    const more =
      terms.missing.length > DETAIL_TERMS ? ` and ${terms.missing.length - DETAIL_TERMS} more` : "";
    const v = unverified(
      at(),
      "stale",
      `The source changed since this fact was pinned, and ${terms.missing.length} of ${terms.terms.length} terms are missing from it: ${named}${more}.`,
      source,
    );
    v.missingTerms = terms.missing;
    return v;
  }
  return verdict(
    at(),
    "terms-present",
    "stale",
    `The source changed since this fact was pinned; all ${terms.terms.length} terms still occur in it, but ${TERM_CHECK_CAVEAT}.`,
    source,
  );
}

// --- cache --------------------------------------------------------------------------------------

async function readCache(
  fact: Fact,
  recipe: SourceRecipe & { kind: FetchedKind },
  deps: VerifyDeps,
): Promise<Verdict | undefined> {
  if (!deps.state) return undefined;
  const maxAge = deps.sources.maxAge[recipe.kind];
  if (!(maxAge > 0)) return undefined;
  try {
    const entry = await deps.state.getVerdict(deps.store, fact.key, deps.storeRevision);
    if (!entry) return undefined;
    const stored = Date.parse(entry.at);
    const age = now(deps.clock).getTime() - stored;
    // A future or unreadable timestamp is a miss, not a fresh entry.
    if (!Number.isFinite(age) || age < 0 || age >= maxAge) return undefined;
    const valid = validateVerdict(entry.verdict);
    if (!valid.ok) return undefined;
    return { ...valid.value, cached: true };
  } catch {
    return undefined;
  }
}

async function writeCache(fact: Fact, deps: VerifyDeps, v: Verdict, at: string): Promise<void> {
  if (!deps.state) return;
  try {
    await deps.state.putVerdict(deps.store, fact.key, deps.storeRevision, { verdict: v, at });
  } catch {
    // A failed cache write leaves the verdict itself correct.
  }
}

// --- helpers ------------------------------------------------------------------------------------

function now(clock: Clock): Date {
  const d = clock.now();
  if (!(d instanceof Date) || !Number.isFinite(d.getTime())) throw new Error("invalid clock");
  return d;
}

type FetchResult<T> = T | FetchFailure;

/** Runs a fetcher call; a throw or a malformed result becomes an `unreachable` failure. */
async function guard<T extends { ok: true; rev: string }>(
  call: () => Promise<FetchResult<T>>,
): Promise<FetchResult<T>> {
  try {
    const r = await call();
    if (
      r &&
      typeof r === "object" &&
      (r.ok === false || (r.ok === true && typeof r.rev === "string"))
    )
      return r;
    return { ok: false, reason: "unreachable", detail: "the fetcher returned a malformed result" };
  } catch (e) {
    return {
      ok: false,
      reason: "unreachable",
      detail: e instanceof Error ? e.message : "the fetcher failed",
    };
  }
}

function fetchFailed(f: FetchFailure, at: string, source: Verdict["source"]): Verdict {
  if (f.reason === "not-allowed") {
    return unverified(
      at,
      "source-not-allowed",
      "The fetcher refused the source as not allowed, so it was not read.",
      source,
    );
  }
  if (f.reason === "deadline") {
    return unverified(
      at,
      "deadline",
      "The time limit was reached while the source was being fetched.",
      source,
    );
  }
  return unverified(
    at,
    "source-unreachable",
    `The source could not be read (${f.reason}), so nothing was checked.`,
    source,
  );
}

function sourceOf(fact: Fact): Verdict["source"] {
  if (!fact.sourceId) return undefined;
  const resource = fact.sourceRef?.resource ?? (fact.source ? locationOf(fact.source) : undefined);
  return resource === undefined ? undefined : { id: fact.sourceId, resource };
}

function locationOf(recipe: SourceRecipe): string | undefined {
  switch (recipe.kind) {
    case "git":
      return `${recipe.repo} ${recipe.path}`;
    case "http":
      return recipe.url;
    case "file":
      return recipe.path;
    default:
      return undefined;
  }
}

function withRev(source: Verdict["source"], rev: string): Verdict["source"] {
  return source && { ...source, rev };
}

function short(rev: string): string {
  return /^[0-9a-f]{40,64}$/.test(rev) ? rev.slice(0, 12) : rev;
}

function verdict(
  at: string,
  level: Exclude<Level, "unverified">,
  problem: Problem | undefined,
  detail: string,
  source: Verdict["source"],
): Verdict {
  const v: Verdict = {
    level,
    verified: VERIFIED_LEVELS.includes(level),
    detail,
    checkedAt: at,
    cached: false,
  };
  if (problem) v.problem = problem;
  if (source) v.source = source;
  return v;
}

function unverified(
  at: string,
  problem: Problem,
  detail: string,
  source?: Verdict["source"],
): Verdict {
  const v: Verdict = {
    level: "unverified",
    verified: false,
    problem,
    detail,
    checkedAt: at,
    cached: false,
  };
  if (source) v.source = source;
  return v;
}

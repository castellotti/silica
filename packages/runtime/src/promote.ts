// Promotion: a fact that rests on a person's word becomes a fact checked against a source, once the
// source holds the same value (typically after an upstream proposal was merged). Silica fetches the
// source itself and runs the submit gate on the fact's value; the store's writer proposes the change.

import {
  type AllowRule,
  type ChangeSet,
  type Extract,
  type Fact,
  type FactKey,
  isAllowedBy,
  parseHttpsUrl,
  planFact,
  proposeSubmission,
  type RepairDeps,
  type SourceRecipe,
  type StoreUpdate,
  sourceResource,
  type UpstreamRecord,
  upstreamAllowRule,
  urlPathPlain,
  validateExtract,
  validateSourceRecipe,
  wholeSeconds,
} from "@castellotti/core";
import { fetchSource, type PinContext } from "./pin.ts";
import { sentence, sourceIdFor } from "./submit.ts";

export interface PromoteRequest {
  /** Store id; default: the first store. */
  store?: string;
  /** The key of an attested fact. */
  fact: string;
  /** Where the value is now; default: where the fact was proposed upstream, at its branch. */
  source?: unknown;
  /** How to read it; default: the proposed section. */
  extract?: unknown;
  deadlineMs?: number;
}

export type PromoteOutcome = "accepted" | "rejected" | "refused";

export type PromoteReason =
  | "invalid"
  | "unknown-fact"
  | "not-attested"
  | "no-source"
  | "source-not-allowed"
  | "source-unreachable"
  | "extract-failed"
  | "no-terms"
  | "not-in-source"
  | "cannot-write";

export interface PromoteResult {
  store: string;
  outcome: PromoteOutcome;
  reason?: PromoteReason;
  /** One plain sentence. */
  detail: string;
  key?: string;
  /** How the fact is checked from now on. */
  mode?: "derived" | "pinned";
  /** The source the value was looked for in. */
  source?: SourceRecipe;
  missingTerms?: string[];
  /** For `source-not-allowed`: the rule that would allow the source, and the list it goes in. */
  allow?: { list: "sources.allow" | "egress.allow"; rule: AllowRule };
  storeUpdate?: StoreUpdate;
}

export interface PromoteContext extends PinContext {
  write: RepairDeps["write"];
  repair: Omit<RepairDeps, "store" | "clock" | "adapter" | "write" | "contributor">;
  /** Where the fact was proposed upstream, if Silica recorded it. */
  proposal(key: FactKey): Promise<UpstreamRecord | undefined>;
}

/** The narrowest rule that allows the source: its repository's file, its URL's path, its file. */
export function allowRuleFor(recipe: SourceRecipe): AllowRule | undefined {
  switch (recipe.kind) {
    case "git": {
      const rule = upstreamAllowRule(recipe.repo);
      return rule === undefined ? undefined : { ...rule, path: recipe.path };
    }
    case "http": {
      const url = parseHttpsUrl(recipe.url);
      if (url === undefined) return undefined;
      const host = url.port === undefined ? url.host : `${url.host}:${url.port}`;
      // A path no path rule can allow gets the host's rule.
      return urlPathPlain(url.path)
        ? { kind: "http", host, path: url.path }
        : { kind: "http", host };
    }
    case "file":
      return { kind: "file", path: recipe.path };
    case "attested":
      return undefined;
  }
}

export async function promote(
  ctx: PromoteContext,
  request: PromoteRequest,
): Promise<PromoteResult> {
  const store = ctx.storeId;
  const no = (
    outcome: PromoteOutcome,
    reason: PromoteReason,
    detail: string,
    extra: Partial<PromoteResult> = {},
  ): PromoteResult => ({ store, outcome, reason, detail, ...extra });

  // 1. The fact: present, and resting on a person's word.
  const key = request.fact as FactKey;
  const fact =
    typeof request.fact === "string" ? (await ctx.okf.snapshot()).getFact(key) : undefined;
  if (fact === undefined) {
    return no(
      "rejected",
      "unknown-fact",
      `The store has no fact ${sentence(String(request.fact), 120)}.`,
    );
  }
  if (fact.mode !== "attested" || fact.attest === undefined) {
    return no(
      "rejected",
      "not-attested",
      `${key} does not rest on a person's word, so there is nothing to promote.`,
      { key },
    );
  }
  if (fact.state !== "present" || fact.value === undefined) {
    return no("rejected", "invalid", `${key} holds no value to look for.`, { key });
  }

  // 2. Where to look, and how: given, or where the fact was proposed upstream. What Silica
  // recorded is checked like what a caller gives.
  const proposed =
    request.source === undefined || request.extract === undefined
      ? await ctx.proposal(key).catch(() => undefined)
      : undefined;
  const givenSource =
    request.source ??
    (proposed !== undefined
      ? {
          kind: "git",
          repo: proposed.repo,
          path: proposed.path,
          ...(proposed.base !== undefined ? { ref: proposed.base } : {}),
        }
      : undefined);
  if (givenSource === undefined) {
    return no(
      "rejected",
      "no-source",
      `Give a source: Silica has no record of proposing ${key} upstream.`,
      { key },
    );
  }
  const checkedSource = validateSourceRecipe(givenSource);
  if (!checkedSource.ok) {
    return no(
      "rejected",
      "invalid",
      `The source${request.source === undefined ? " Silica recorded" : ""} is not valid: ${checkedSource.errors[0]?.message ?? "unknown"}.`,
      { key },
    );
  }
  const recipe = checkedSource.value;
  if (recipe.kind === "attested") {
    return no(
      "rejected",
      "invalid",
      "A promotion needs a source Silica can read, not another attestation.",
      { key },
    );
  }
  const givenExtract =
    request.extract ??
    (proposed !== undefined && request.source === undefined
      ? { kind: "md-section", heading: proposed.heading, level: proposed.level }
      : undefined);
  let extract: Extract | undefined;
  if (givenExtract !== undefined) {
    const checked = validateExtract(givenExtract);
    if (!checked.ok) {
      return no(
        "rejected",
        "invalid",
        `The extractor${request.extract === undefined ? " Silica recorded" : ""} is not valid: ${checked.errors[0]?.message ?? "unknown"}.`,
        { key },
      );
    }
    extract = checked.value;
  }

  // 3. The source must be one the store reads; Silica never changes an allowlist.
  const config = ctx.store.config;
  for (const [list, rules] of [
    ["sources.allow", config.sources.allow],
    ["egress.allow", ctx.egress],
  ] as const) {
    if (rules === undefined || isAllowedBy(recipe, rules)) continue;
    const rule = allowRuleFor(recipe);
    return no(
      "refused",
      "source-not-allowed",
      `The source is not on the ${list === "sources.allow" ? "store's" : "deployment's"} ${list}, so it was not read.`,
      { key, source: recipe, ...(rule !== undefined ? { allow: { list, rule } } : {}) },
    );
  }

  // 4. The gate: the source must hold the fact's value.
  const fetched = await fetchSource(ctx, recipe, request.deadlineMs ?? ctx.deadlineMs);
  if (!fetched.ok) {
    return no("rejected", "source-unreachable", sentence(fetched.detail), { key, source: recipe });
  }
  const snapshot = await ctx.okf.snapshot();
  const inConcept = snapshot.listFacts().filter((f) => f.concept === fact.concept);
  const sourceId = sourceIdFor(recipe, fact, inConcept);
  const { mode: _m, extract: _e, pin: _p, unpinned: _u, ...rest } = fact;
  const now = ctx.clock.now();
  const plan = planFact({
    fact: { ...rest, source: recipe, sourceId } as Omit<
      Fact,
      "mode" | "extract" | "pin" | "unpinned"
    >,
    ...(extract ? { extract } : {}),
    text: fetched.fetched.text,
    rev: fetched.fetched.rev,
    now,
    extractOptions: { allowRegex: config.sources.allowRegexExtractor, parseYaml: ctx.parseYaml },
  });
  if (!plan.ok) {
    return no(
      "rejected",
      plan.reason,
      `The source does not hold the fact's value yet (has the change been merged?): ${plan.detail}`,
      {
        key,
        source: recipe,
        ...(plan.missingTerms ? { missingTerms: plan.missingTerms } : {}),
      },
    );
  }

  // 5. The change: checked against the source, the attestation removed, the source cited instead
  // of the person's word. Where the person said it goes in the proposal's text, not the source.
  // A source id the concept already uses keeps the name its `sources[]` entry gives it.
  const resource =
    [fact, ...inConcept].find((f) => f.sourceId === sourceId)?.sourceRef?.resource ??
    sourceResource(recipe);
  const change: ChangeSet = {
    store,
    concept: fact.concept,
    op: "update-fact",
    fact: {
      id: fact.id,
      at: fact.at,
      source: sourceId,
      mode: plan.mode,
      extract: plan.extract,
      ...(plan.pin ? { pin: plan.pin } : {}),
    },
    unset: plan.pin
      ? ["attest"]
      : ["attest", ...(fact.pin !== undefined ? (["pin"] as const) : [])],
    cite: true,
    ...(fact.sourceId !== undefined && fact.sourceId !== sourceId ? { uncite: fact.sourceId } : {}),
    value: fact.value,
    source: { id: sourceId, resource, recipe },
    stamp: { by: "process:silica", at: wholeSeconds(now), verified: true },
    ...(config.write.log
      ? {
          log: {
            kind: "Update" as const,
            text: `Promoted ${key}: checked against ${resource} instead of a person's word${fact.attest.ref !== undefined ? ` (said at ${fact.attest.ref})` : ""}.`,
          },
        }
      : {}),
  };
  const storeUpdate = await proposeSubmission(
    {
      key,
      value: fact.value,
      change,
      source: { resource, rev: fetched.fetched.rev },
      mode: plan.mode,
      promoted: fact.attest,
    },
    { ...ctx.repair, store, clock: ctx.clock, adapter: ctx.okf, write: ctx.write },
    { expiresAt: now.getTime() + (request.deadlineMs ?? ctx.deadlineMs) },
  );
  if (storeUpdate.failed) {
    return no(
      "rejected",
      "cannot-write",
      `The source holds the value, but the store could not take the change: ${sentence(storeUpdate.detail ?? "unknown")}`,
      { key, mode: plan.mode, source: recipe },
    );
  }
  return {
    store,
    outcome: "accepted",
    detail: `The source holds the value (${plan.mode}); the fact is proposed to be checked against it instead of a person's word.`,
    key,
    mode: plan.mode,
    source: recipe,
    storeUpdate,
  };
}

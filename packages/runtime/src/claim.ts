// Checking a claim: a value and the source it was found in, answered without writing anything.
// This is the read-only half of the submit gate (C.8): the same source rules and the same decision
// about how the value would be checked, but nothing is proposed to the store and nothing recorded.

import {
  type Extract,
  type Fact,
  type FactKey,
  isSourcePermitted,
  MAX_SUBMIT_VALUE,
  planFact,
  type SourceRecipe,
  validateExtract,
  validateSourceRecipe,
} from "@silica/core";
import { fetchSource, type PinContext } from "./pin.ts";
import type { SubmitReason } from "./submit.ts";

export interface ClaimRequest {
  /** Store id; default: the first store. */
  store?: string;
  value: string;
  source: unknown;
  extract?: unknown;
  deadlineMs?: number;
}

/** `supported`: the source holds the value. `unsupported`: it does not. `refused`: not looked at. */
export type ClaimOutcome = "supported" | "unsupported" | "refused";

export interface ClaimResult {
  store: string;
  outcome: ClaimOutcome;
  reason?: SubmitReason;
  /** One plain sentence. */
  detail: string;
  /** How the value would be checked from now on, if it were stored. */
  mode?: "derived" | "pinned";
  /** The terms of the value the source lacks. */
  missingTerms?: string[];
}

const refuse = (
  store: string,
  outcome: ClaimOutcome,
  reason: SubmitReason,
  detail: string,
  extra: Partial<ClaimResult> = {},
): ClaimResult => ({ store, outcome, reason, detail, ...extra });

/** A claim is checked as if it were the value of a fact of this name; the name is never shown. */
const CLAIM_FACT = {
  key: "claim#claim" as FactKey,
  concept: "claim",
  id: "claim",
  title: "claim",
  at: { section: "claim" },
  state: "present" as const,
  sourceId: "claim",
};

/** Fetches the source under the store's allowlist and says whether it supports the value. */
export async function checkClaim(ctx: PinContext, request: ClaimRequest): Promise<ClaimResult> {
  const storeId = ctx.storeId;
  const invalid = (detail: string) => refuse(storeId, "refused", "invalid", detail);
  if (typeof request.value !== "string" || request.value.trim() === "") {
    return invalid("The claim has no value.");
  }
  if (request.value.length > MAX_SUBMIT_VALUE) {
    return invalid(`The value is longer than ${MAX_SUBMIT_VALUE} characters.`);
  }
  const checked = validateSourceRecipe(request.source);
  if (!checked.ok) {
    return invalid(`The source is not valid: ${checked.errors[0]?.message ?? "unknown"}.`);
  }
  const recipe: SourceRecipe = checked.value;
  if (recipe.kind === "attested") {
    return invalid("An attested source cannot be checked: there is nothing to fetch.");
  }
  let given: Extract | undefined;
  if (request.extract !== undefined) {
    const e = validateExtract(request.extract);
    if (!e.ok) return invalid(`The extractor is not valid: ${e.errors[0]?.message ?? "unknown"}.`);
    given = e.value;
  }
  const config = ctx.store.config;
  if (!isSourcePermitted(recipe, config.sources.allow, ctx.egress)) {
    return refuse(
      storeId,
      "refused",
      "source-not-allowed",
      "The source is not on the store's allowlist, so it was not fetched.",
    );
  }
  const fetched = await fetchSource(ctx, recipe, request.deadlineMs ?? ctx.deadlineMs);
  if (!fetched.ok) {
    return refuse(storeId, "unsupported", "source-unreachable", oneLine(fetched.detail));
  }
  const plan = planFact({
    fact: { ...CLAIM_FACT, value: request.value, source: recipe } as Omit<
      Fact,
      "mode" | "extract" | "pin" | "unpinned"
    >,
    ...(given ? { extract: given } : {}),
    text: fetched.fetched.text,
    rev: fetched.fetched.rev,
    now: ctx.clock.now(),
    extractOptions: { allowRegex: config.sources.allowRegexExtractor, parseYaml: ctx.parseYaml },
  });
  if (!plan.ok) {
    return refuse(
      storeId,
      "unsupported",
      plan.reason,
      plan.detail,
      plan.missingTerms ? { missingTerms: plan.missingTerms } : {},
    );
  }
  return {
    store: storeId,
    outcome: "supported",
    detail:
      plan.mode === "derived"
        ? "The source reproduces the value exactly."
        : "The source holds the terms of the value (not the exact text).",
    mode: plan.mode,
  };
}

function oneLine(text: string, max = 300): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

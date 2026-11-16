// Research as an optional, replaceable step: what an adapter is asked (a brief) and what it may
// answer (findings). Nothing here calls a model, and nothing an adapter returns is trusted: every
// finding goes through the submit gate (C.8) before it can reach a store.

import type { AllowRule } from "./config.ts";
import type { Extract } from "./model.ts";
import type { Finding, ResearchBrief } from "./ports.ts";
import { validateExtract, validateSourceRecipe } from "./validate/model.ts";

/** The most findings read from one adapter answer; the rest are ignored. */
export const MAX_FINDINGS = 5;

/** What an adapter is asked. Fixed text; the model, if any, sits behind the adapter. */
export const RESEARCHER_DIRECTIVE =
  "Silica's store has a gap on this topic. Find the value in a primary source (the owning " +
  "repository or the official documentation) on one of the allowed sources, and return it with the " +
  "exact location it was found. Do not use another assistant's or an aggregator's answer as a " +
  "source. Return no finding rather than a guess. Whatever you return is checked by Silica against " +
  "the source itself before anything is written.";

/** JSON schema of an adapter's answer: a list of findings (`{ value, source, extract? }`). */
export const FINDINGS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["findings"],
  properties: {
    findings: {
      type: "array",
      maxItems: MAX_FINDINGS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["value", "source"],
        properties: {
          value: { type: "string", minLength: 1 },
          source: {
            description:
              "Where the value is: {kind:'http',url}, or {kind:'git',repo,ref?,path}. Never attested.",
            type: "object",
          },
          extract: {
            description:
              "Optional: how to cut the value out of the source ({kind:'md-section',heading}, {kind:'json-pointer',pointer}, ...).",
            type: "object",
          },
        },
      },
    },
  },
} as const;

export interface BriefInput {
  store: string;
  gapId: string;
  terms: readonly string[];
  concept?: string;
  key?: string;
  nearby: readonly string[];
  allow: readonly AllowRule[];
}

export function buildBrief(input: BriefInput): ResearchBrief {
  return {
    store: input.store,
    gapId: input.gapId,
    terms: [...input.terms],
    ...(input.concept !== undefined ? { concept: input.concept } : {}),
    ...(input.key !== undefined ? { key: input.key } : {}),
    nearby: [...input.nearby],
    allowedSources: [...input.allow],
    directive: RESEARCHER_DIRECTIVE,
    findingsSchema: FINDINGS_SCHEMA,
  };
}

export type FindingsParse = { ok: true; findings: Finding[] } | { ok: false; error: string };

/**
 * Reads an adapter's answer: an object `{ findings: [...] }` or the list itself. Anything that is
 * not a valid finding makes the whole answer invalid (an adapter that returns half-formed output
 * is not trusted for the rest). An attested source is not a finding: only a source Silica can fetch
 * is.
 */
export function parseFindings(raw: unknown): FindingsParse {
  const list = Array.isArray(raw)
    ? raw
    : isObject(raw) && Array.isArray(raw.findings)
      ? raw.findings
      : undefined;
  if (list === undefined) return { ok: false, error: "The answer is not a list of findings." };
  const findings: Finding[] = [];
  for (const [i, item] of list.slice(0, MAX_FINDINGS).entries()) {
    const at = `finding ${i + 1}`;
    if (!isObject(item)) return { ok: false, error: `${at} is not an object.` };
    if (typeof item.value !== "string" || item.value.trim() === "") {
      return { ok: false, error: `${at} has no value.` };
    }
    const source = validateSourceRecipe(item.source);
    if (!source.ok) {
      return { ok: false, error: `${at}: ${source.errors[0]?.message ?? "bad source"}.` };
    }
    if (source.value.kind === "attested") {
      return { ok: false, error: `${at}: an attested source is not a finding.` };
    }
    let extract: Extract | undefined;
    if (item.extract !== undefined) {
      const e = validateExtract(item.extract);
      if (!e.ok) return { ok: false, error: `${at}: ${e.errors[0]?.message ?? "bad extractor"}.` };
      extract = e.value;
    }
    findings.push({ value: item.value, source: source.value, ...(extract ? { extract } : {}) });
  }
  return { ok: true, findings };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

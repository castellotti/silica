// The input and output schemas of the four tools. The SDK checks every result against its output
// schema, so these are also the contract a client can rely on.

import {
  LEVELS,
  MAX_ATTEST_REF,
  MAX_ATTEST_SAID,
  MAX_LOOKUP_QUERIES,
  MAX_WITHIN,
  MAX_WITHIN_PREFIX,
  PROBLEMS,
} from "@castellotti/core";
import * as z from "zod/v4";

const store = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe("Store id. Leave out to use the default store, or to search every store.");

/** Where a value comes from. Silica fetches it itself; a copy of the text is never accepted. */
export const SourceSchema = z
  .union([
    z.strictObject({
      kind: z.literal("http"),
      url: z.string().max(2000).describe("An https URL on the store's source allowlist."),
    }),
    z.strictObject({
      kind: z.literal("file"),
      path: z.string().max(1000).describe("A path inside the store, e.g. snapshots/a/README.md."),
    }),
    z.strictObject({
      kind: z.literal("git"),
      repo: z.string().max(2000).describe("A git remote on the store's source allowlist."),
      path: z.string().max(1000).describe("The file's path inside the repository."),
      ref: z
        .string()
        .max(200)
        .optional()
        .describe("Branch, tag or commit; default: the default branch."),
    }),
    z.strictObject({
      kind: z.literal("attested"),
      // Attestation is accepted only by stores that allow it; the engine says so if not.
    }),
  ])
  .describe(
    "The source: an http, file or git recipe. 'attested' (a named person vouches, no fetch) is only for stores that accept it.",
  );

/** How to read the region of the source that holds the value. Omit it and Silica finds one. */
export const ExtractSchema = z
  .union([
    z.strictObject({ kind: z.literal("whole") }),
    z.strictObject({
      kind: z.literal("md-section"),
      heading: z.string().max(500),
      level: z.number().int().min(1).max(6).optional(),
    }),
    z.strictObject({
      kind: z.literal("md-codeblock"),
      heading: z.string().max(500),
      index: z.number().int().min(0).max(1000),
    }),
    z.strictObject({ kind: z.literal("json-pointer"), pointer: z.string().max(1000) }),
    z.strictObject({
      kind: z.literal("text-between"),
      start: z.string().max(500),
      end: z.string().max(500),
    }),
    z.strictObject({
      kind: z.literal("regex"),
      pattern: z.string().max(500),
      group: z.number().int().min(0).max(20).optional(),
      flags: z.string().max(10).optional(),
    }),
  ])
  .describe("Which part of the source holds the value. Optional: Silica looks for one.");

const search = z.string().min(1).max(1000);

export const LookupInput = z
  .object({
    query: search
      .optional()
      .describe("What you want to know, in plain words; the question or the key terms."),
    queries: z
      .array(search)
      .min(1)
      .max(MAX_LOOKUP_QUERIES)
      .optional()
      .describe(
        "Several searches for one question (other phrasings, other key terms), instead of " +
          "'query': they are answered in one call, their facts merged with each fact once. " +
          "Give exactly one of 'query' or 'queries'.",
      ),
    store,
    limit: z.number().int().min(1).max(25).optional().describe("Most facts to return (default 5)."),
    within: z
      .array(z.string().min(1).max(MAX_WITHIN_PREFIX))
      .max(MAX_WITHIN)
      .optional()
      .describe(
        "Concept-path prefixes to confine the lookup to, e.g. ['turns/abc/'] for the concepts in " +
          "that folder: only their facts are searched, ranked and returned, so an answer inside a " +
          "part of a large store is not crowded out by the rest. Whole path segments; leave out " +
          "for the whole store. Applies to every search.",
      ),
  })
  .refine((args) => (args.query === undefined) !== (args.queries === undefined), {
    message: "Give exactly one of 'query' or 'queries'.",
  });

export const VerifyInput = z.object({
  keys: z
    .array(z.string().min(1).max(400))
    .min(1)
    .max(50)
    .optional()
    .describe("Fact keys (concept#fact) of the store to check against their sources now."),
  fact: z
    .strictObject({
      value: z.string().min(1).max(65_536).describe("The value to check."),
      source: SourceSchema,
      extract: ExtractSchema.optional(),
    })
    .optional()
    .describe("A value and its source to check, without storing anything."),
  store,
});

export const SubmitInput = z.object({
  value: z.string().min(1).max(65_536).describe("The new or corrected value, as text."),
  source: SourceSchema,
  extract: ExtractSchema.optional(),
  target: z
    .string()
    .min(1)
    .max(400)
    .optional()
    .describe(
      "A fact key (concept#fact) to correct, or a concept id to add a fact to. For a person's word in a store with a notes folder, leave it out (or name a new concept in that folder) and give a title: a new note is made.",
    ),
  gapId: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("The gap this answers (from a lookup's research directive); supplies the target."),
  title: z
    .string()
    .min(1)
    .max(80)
    .optional()
    .describe("Name of the new section, when adding a fact to a concept; the title of a new note."),
  attestExpires: z
    .string()
    .max(10)
    .optional()
    .describe(
      "For an 'attested' source only: the date (YYYY-MM-DD) the attestation ends. May be left out where the store sets a default length.",
    ),
  ref: z
    .string()
    .min(1)
    .max(MAX_ATTEST_REF)
    .optional()
    .describe(
      "For an 'attested' source only: where the person said it (a URL or a reference the client understands, one line). Never fetched.",
    ),
  said: z
    .string()
    .min(1)
    .max(MAX_ATTEST_SAID)
    .optional()
    .describe(
      "For an 'attested' source only: the person's own words, as given. Stored verbatim in the store and the pull request.",
    ),
  tags: z
    .array(z.string().min(1).max(40))
    .max(8)
    .optional()
    .describe("For a new note only: its tags (words of letters, digits, '-', '_' or '/')."),
  store,
});

const UpstreamEditSchema = z.object({
  kind: z
    .enum(["append-section", "replace-section"])
    .describe(
      "append-section adds a section at the end of the file; replace-section replaces the text under an existing heading (its subsections are kept).",
    ),
  heading: z.string().min(1).max(120).describe("The section's heading, as plain text without '#'."),
  level: z
    .number()
    .int()
    .min(1)
    .max(6)
    .optional()
    .describe("The heading's level (2 for '##'). Default for a new section: 2."),
  text: z
    .string()
    .min(1)
    .max(65_536)
    .describe("The section's text, written by you and confirmed by the person; markdown."),
});

export const ProposeInput = z.object({
  fact: z.string().min(1).max(400).describe("The key (concept#fact) of an attested fact."),
  target: z.object({
    repo: z
      .string()
      .min(1)
      .max(400)
      .describe("The repository, as the deployment lists it (silica_status says whether any are)."),
    path: z.string().min(1).max(400).describe("A markdown file (.md) in it, relative to its root."),
    ref: z
      .string()
      .min(1)
      .max(255)
      .optional()
      .describe("The branch to read and propose to. Default: the one the deployment configures."),
  }),
  edit: UpstreamEditSchema,
  store,
});

export const PromoteInput = z.object({
  fact: z.string().min(1).max(400).describe("The key (concept#fact) of an attested fact."),
  source: SourceSchema.optional().describe(
    "Where the value is now. Default: the file Silica proposed the fact to upstream, at its branch.",
  ),
  extract: ExtractSchema.optional().describe(
    "How to read the value from the source. Default: the section Silica proposed.",
  ),
  store,
});

export const StatusInput = z.object({});

const Verdict = z.looseObject({
  level: z.enum(LEVELS),
  verified: z.boolean(),
  problem: z.enum(PROBLEMS).optional(),
  detail: z.string(),
  source: z
    .looseObject({ id: z.string(), resource: z.string(), rev: z.string().optional() })
    .optional(),
  checkedAt: z.string(),
  cached: z.boolean(),
  missingTerms: z.array(z.string()).optional(),
  liveValue: z.string().optional(),
});

const RecipeOp = z.discriminatedUnion("op", [
  z.looseObject({ op: z.literal("create_branch"), branch: z.string(), from: z.string() }),
  z.looseObject({
    op: z.literal("create_or_update_file"),
    branch: z.string(),
    path: z.string(),
    content: z.string(),
    message: z.string(),
  }),
  z.looseObject({
    op: z.literal("create_pull_request"),
    head: z.string(),
    base: z.string(),
    title: z.string(),
    body: z.string(),
  }),
]);

export const StoreUpdate = z.looseObject({
  status: z.enum(["pr-opened", "merged", "recipe", "queued", "disabled"]),
  url: z.string().optional(),
  detail: z.string().optional(),
  recipe: z.array(RecipeOp).optional(),
});

const Truncated = z
  .strictObject({
    note: z.string(),
    omitted: z.record(z.string(), z.number().int()),
  })
  .optional();

const Coverage = z.enum(["covered", "partial", "not-covered"]);

export const LookupOutput = z.looseObject({
  coverage: Coverage,
  /** Plain-text rendering of the whole answer, ready to read out. */
  summary: z.string(),
  stores: z.array(
    z.looseObject({
      id: z.string(),
      revision: z.string(),
      coverage: Coverage,
      facts: z.number().int(),
    }),
  ),
  facts: z.array(
    z.looseObject({
      store: z.string(),
      key: z.string(),
      title: z.string(),
      value: z.string(),
      verdict: Verdict,
      storeUpdate: StoreUpdate.optional(),
      attestExpires: z.string().optional(),
      attestRef: z.string().optional(),
      attestLapsesInDays: z.number().int().optional(),
    }),
  ),
  gaps: z.array(
    z.looseObject({
      store: z.string(),
      key: z.string(),
      title: z.string(),
      state: z.enum(["absent", "placeholder"]),
      verdict: Verdict,
    }),
  ),
  listed: z
    .array(
      z.looseObject({
        id: z.string(),
        title: z.string(),
        description: z.string().optional(),
        access: z.string(),
        audience: z.enum(["public", "restricted"]),
        remote: z.string(),
      }),
    )
    .optional(),
  skipped: z.array(z.looseObject({ id: z.string(), error: z.string() })).optional(),
  research: z
    .array(
      z.looseObject({
        store: z.string(),
        needed: z.literal(true),
        gapId: z.string(),
        directive: z.string(),
        submitTool: z.literal("silica_submit"),
        query: z.string().optional(),
      }),
    )
    .optional(),
  queries: z
    .array(
      z.looseObject({
        store: z.string(),
        query: z.string(),
        keys: z.array(z.string()),
        gapId: z.string().optional(),
      }),
    )
    .optional(),
  capabilities: z.looseObject({ llm: z.boolean(), write: z.string() }),
  truncated: Truncated,
});

export const VerifyOutput = z.looseObject({
  kind: z.enum(["keys", "claim"]).describe("Which form of the request this answers."),
  store: z.string(),
  ok: z.boolean().describe("Every fact checked out, or (for a claim) the source supports it."),
  summary: z.string(),
  storeRevision: z.string().optional(),
  facts: z
    .array(
      z.looseObject({
        key: z.string(),
        title: z.string(),
        verdict: Verdict,
        ok: z.boolean(),
        attestExpires: z.string().optional(),
        attestRef: z.string().optional(),
        attestLapsesInDays: z.number().int().optional(),
        retried: z.boolean().optional(),
      }),
    )
    .optional(),
  unknown: z.array(z.string()).optional(),
  claim: z
    .looseObject({
      outcome: z.enum(["supported", "unsupported", "refused"]),
      reason: z.string().optional(),
      detail: z.string(),
      mode: z.enum(["derived", "pinned"]).optional(),
      missingTerms: z.array(z.string()).optional(),
    })
    .optional(),
  truncated: Truncated,
});

export const SubmitOutput = z.looseObject({
  store: z.string(),
  outcome: z.enum(["accepted", "rejected", "refused", "no-change"]),
  reason: z.string().optional(),
  detail: z.string(),
  key: z.string().optional(),
  mode: z.enum(["derived", "pinned", "attested"]).optional(),
  level: z.enum(LEVELS).optional(),
  missingTerms: z.array(z.string()).optional(),
  storeUpdate: StoreUpdate.optional(),
  truncated: Truncated,
});

export const ProposeOutput = z.looseObject({
  store: z.string(),
  outcome: z.enum(["proposed", "rejected", "refused"]),
  reason: z.string().optional(),
  detail: z.string(),
  key: z.string().optional(),
  mode: z.enum(["derived", "pinned"]).optional(),
  missingTerms: z.array(z.string()).optional(),
  target: z
    .looseObject({
      repo: z.string(),
      path: z.string(),
      heading: z.string(),
      level: z.number().int(),
      base: z.string().optional(),
    })
    .optional(),
  proposal: z
    .looseObject({
      status: z.string(),
      url: z.string().optional(),
      branch: z.string().optional(),
      detail: z.string(),
    })
    .optional(),
  truncated: Truncated,
});

export const PromoteOutput = z.looseObject({
  store: z.string(),
  outcome: z.enum(["accepted", "rejected", "refused"]),
  reason: z.string().optional(),
  detail: z.string(),
  key: z.string().optional(),
  mode: z.enum(["derived", "pinned"]).optional(),
  source: z.looseObject({ kind: z.string() }).optional(),
  missingTerms: z.array(z.string()).optional(),
  allow: z
    .looseObject({
      list: z.enum(["sources.allow", "egress.allow"]),
      rule: z.looseObject({ kind: z.string() }),
    })
    .optional(),
  storeUpdate: StoreUpdate.optional(),
  truncated: Truncated,
});

export const StatusOutput = z.looseObject({
  summary: z.string(),
  stores: z.array(
    z.looseObject({
      id: z.string(),
      state: z.enum(["available", "unreachable"]),
      revision: z.string().optional(),
      errors: z.number().int().optional(),
      warnings: z.number().int().optional(),
      lastRefresh: z.string().optional(),
      problem: z.string().optional(),
      write: z.looseObject({ mode: z.string(), allowed: z.boolean() }).optional(),
      attestations: z
        .looseObject({
          attested: z.number().int(),
          lapsing: z.number().int(),
          lapsed: z.number().int(),
        })
        .optional(),
    }),
  ),
  directories: z.number().int(),
  listed: z.number().int(),
  lookups: z.looseObject({
    total: z.number().int(),
    notCovered: z.number().int(),
    researchNeeded: z.number().int(),
    days: z.number().int(),
  }),
  gaps: z.looseObject({ open: z.number().int(), total: z.number().int() }),
  upstream: z.looseObject({ repos: z.number().int() }).optional(),
  capabilities: z.looseObject({ llm: z.boolean(), write: z.string() }),
  truncated: Truncated,
});

// The MCP server: four tools over one engine. Every call stands alone (no session state); what a
// call may do to a store is decided by the store's own settings and the engine, never by the tool.

import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import type { CrossLookupResult, LookupResult } from "@silica/core";
import type { Engine, VerifyReport } from "@silica/runtime";
import { DEFAULT_MAX_OUTPUT, fit, MIN_MAX_OUTPUT } from "./limit.ts";
import { oneLine } from "./redact.ts";
import {
  LookupInput,
  LookupOutput,
  StatusInput,
  StatusOutput,
  SubmitInput,
  SubmitOutput,
  VerifyInput,
  VerifyOutput,
} from "./schemas.ts";
import { statusReport } from "./status.ts";

export interface SilicaServerOptions {
  /** Most characters of one tool result (default 32,000). Longer results are cut, with a note. */
  maxOutput?: number;
  /**
   * The caller's label, from the transport (a token label), never from tool input. It is credited
   * only where the store allows it. A local stdio server has none.
   */
  contributor?: (ctx: ServerContext) => string | undefined;
  /** Name and version the server reports. */
  info?: { name: string; version: string };
}

/** What a client is told once, when it connects. Clients may drop it, so each tool says it too. */
const INSTRUCTIONS =
  "Silica checks what a knowledge store says against its sources. Call silica_lookup before " +
  "answering from memory about a fact the store may hold: each fact comes with a verdict saying " +
  "whether it was just checked against its source. Prefer verified facts, state the level of " +
  "anything else, and say when the store does not cover a question. Use silica_submit to offer a " +
  "value together with the source it came from; it is checked, never trusted.";

type Result<T> = { content: Array<{ type: "text"; text: string }>; structuredContent: T };
type Failure = { isError: true; content: Array<{ type: "text"; text: string }> };

function failure(error: unknown): Failure {
  const message = oneLine(error instanceof Error ? error.message : String(error), 500);
  return {
    isError: true,
    content: [{ type: "text", text: `Silica could not do this: ${message}` }],
  };
}

/** The result as data and as the same data in text, within the size limit. */
function answer<T extends object>(output: T, max: number, lists: readonly string[]): Result<T> {
  const fitted = fit(output, { max, lists });
  return { content: [{ type: "text", text: fitted.text }], structuredContent: fitted.output };
}

/** One result shape for one store or several. */
function lookupOutput(result: LookupResult | CrossLookupResult) {
  if ("stores" in result) {
    return {
      coverage: result.coverage,
      summary: result.summary,
      stores: result.stores.map((s) => ({ ...s })),
      facts: result.facts.map((f) => ({ ...f })),
      gaps: result.gaps.map((g) => ({ ...g })),
      ...(result.listed ? { listed: result.listed } : {}),
      ...(result.skipped ? { skipped: result.skipped } : {}),
      ...researchOf(result.results),
      capabilities: result.capabilities,
    };
  }
  return {
    coverage: result.coverage,
    summary: result.summary,
    stores: [
      {
        id: result.store,
        revision: result.storeRevision,
        coverage: result.coverage,
        facts: result.facts.length,
      },
    ],
    facts: result.facts.map((f) => ({ ...f, store: result.store })),
    gaps: result.gaps.map((g) => ({ ...g, store: result.store })),
    ...(result.listed ? { listed: result.listed } : {}),
    ...researchOf([result]),
    capabilities: result.capabilities,
  };
}

function researchOf(results: readonly LookupResult[]): {
  research?: Array<{
    store: string;
    gapId: string;
    directive: string;
    submitTool: "silica_submit";
  }>;
} {
  const research = results.flatMap((r) => (r.research ? [{ store: r.store, ...r.research }] : []));
  return research.length > 0 ? { research } : {};
}

function verifyKeys(report: VerifyReport) {
  const bad = report.facts.filter((f) => !f.ok).length;
  const parts = [
    `${report.facts.length - bad} of ${report.facts.length} fact(s) checked out in store "${report.store}".`,
  ];
  for (const f of report.facts.filter((x) => !x.ok)) {
    parts.push(
      `${f.key}: ${f.verdict.level}${f.verdict.problem ? ` (${f.verdict.problem})` : ""}. ${f.verdict.detail}`,
    );
  }
  if (report.unknown.length > 0) parts.push(`Not in the store: ${report.unknown.join(", ")}.`);
  return {
    kind: "keys" as const,
    store: report.store,
    storeRevision: report.storeRevision,
    ok: report.ok,
    summary: parts.join("\n"),
    facts: report.facts,
    unknown: report.unknown,
  };
}

/**
 * Builds the server. What a tool is annotated with follows the stores' write settings as they are
 * now: with every store's write mode `disabled` a call never changes anything, otherwise lookup
 * and submit may propose a change to a store.
 */
export async function createSilicaServer(
  engine: Engine,
  options: SilicaServerOptions = {},
): Promise<McpServer> {
  const max = options.maxOutput ?? DEFAULT_MAX_OUTPUT;
  if (!Number.isInteger(max) || max < MIN_MAX_OUTPUT) {
    throw new RangeError(`maxOutput must be a whole number of at least ${MIN_MAX_OUTPUT}.`);
  }
  const policies = await engine.writePolicies();
  const writes = policies.some((p) => p.policy.mode !== "disabled");
  const server = new McpServer(options.info ?? { name: "silica", version: "0.0.0" }, {
    instructions: INSTRUCTIONS,
  });
  const contributor = (ctx: ServerContext) => options.contributor?.(ctx);

  server.registerTool(
    "silica_lookup",
    {
      title: "Look up a fact in the knowledge store",
      description:
        "Call this BEFORE answering from memory when a question may be covered by the knowledge " +
        "store (facts about the services, systems, limits, commands and settings it documents). " +
        "Silica searches the store and checks each fact it finds against its source before " +
        "answering, so every fact carries a verdict: 'verified' means it was just checked, other " +
        "levels say what could not be. A fact whose source has changed is answered with the " +
        "current value. 'coverage' says whether the store covers the question; when it does not, " +
        "say so rather than guessing, and follow 'research' if it is given.",
      inputSchema: LookupInput,
      outputSchema: LookupOutput,
      annotations: {
        readOnlyHint: !writes,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args, ctx) => {
      try {
        const who = contributor(ctx);
        const result = await engine.lookupAny({
          query: args.query,
          ...(args.store !== undefined ? { store: args.store } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(who !== undefined ? { contributor: who } : {}),
        });
        return answer(lookupOutput(result), max, [
          "facts",
          "gaps",
          "listed",
          "skipped",
          "research",
          "stores",
        ]);
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "silica_verify",
    {
      title: "Check facts, or a value, against their sources",
      description:
        "Call this to re-check facts of the store against their sources right now (give 'keys', " +
        "the fact keys from a lookup, with 'store' set to the store each fact is labelled with), or to check a value you have found elsewhere against the " +
        "source it names (give 'fact': value and source) before relying on it or submitting it. " +
        "Nothing is stored or changed. Give exactly one of 'keys' or 'fact'.",
      inputSchema: VerifyInput,
      outputSchema: VerifyOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        if ((args.keys === undefined) === (args.fact === undefined)) {
          return failure(new Error("Give exactly one of 'keys' or 'fact'."));
        }
        const storeArg = args.store !== undefined ? { store: args.store } : {};
        if (args.keys !== undefined) {
          return answer(verifyKeys(await engine.verify({ facts: args.keys, ...storeArg })), max, [
            "facts",
            "unknown",
          ]);
        }
        const claim = await engine.checkClaim({
          ...(args.fact as NonNullable<typeof args.fact>),
          ...storeArg,
        });
        const { store: storeId, ...rest } = claim;
        return answer(
          {
            kind: "claim" as const,
            store: storeId,
            ok: claim.outcome === "supported",
            summary: `${claim.outcome}: ${claim.detail}`,
            claim: rest,
          },
          max,
          [],
        );
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "silica_submit",
    {
      title: "Offer a value and its source to the knowledge store",
      description:
        "Call this when you have found a value the store lacks or has wrong, together with the " +
        "source it came from (a URL, a file in the store, or a git file on the store's " +
        "allowlist). Silica fetches the source itself and checks that it supports the value; a " +
        "supported value is proposed to the store as a change for review, anything else is " +
        "rejected with what is missing. Never include the source's text: only where it is. " +
        "Set 'store' to the store the fact is labelled with. 'target' is the fact key to correct, or the concept id to add a fact to; a lookup's " +
        "'research' directive gives a gapId instead.",
      inputSchema: SubmitInput,
      outputSchema: SubmitOutput,
      annotations: {
        readOnlyHint: !writes,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args, ctx) => {
      try {
        const who = contributor(ctx);
        const result = await engine.submit({
          value: args.value,
          source: args.source,
          ...(args.extract !== undefined ? { extract: args.extract } : {}),
          ...(args.store !== undefined ? { store: args.store } : {}),
          ...(args.target !== undefined ? { target: args.target } : {}),
          ...(args.gapId !== undefined ? { gapId: args.gapId } : {}),
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.attestExpires !== undefined ? { attestExpires: args.attestExpires } : {}),
          ...(who !== undefined ? { contributor: who } : {}),
        });
        return answer(result, max, ["missingTerms"]);
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "silica_status",
    {
      title: "Show what this Silica service holds",
      description:
        "Call this to see which stores are available, whether each is healthy, whether Silica " +
        "may write changes to it, and how many questions the store could not answer. Takes no " +
        "arguments.",
      inputSchema: StatusInput,
      outputSchema: StatusOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        return answer(await statusReport(engine), max, ["stores"]);
      } catch (e) {
        return failure(e);
      }
    },
  );

  return server;
}

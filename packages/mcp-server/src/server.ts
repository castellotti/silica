// The MCP server: its tools over one engine. Every call stands alone (no session state); what a
// call may do to a store is decided by the store's own settings and the engine, never by the tool.

import type { CrossLookupResult, LookupResult } from "@castellotti/core";
import type { Engine, ProposeRequest, VerifyReport } from "@castellotti/runtime";
import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { DEFAULT_MAX_OUTPUT, fit, MIN_MAX_OUTPUT, serialise } from "./limit.ts";
import type { Logger } from "./log.ts";
import { oneLine } from "./redact.ts";
import {
  LookupInput,
  LookupOutput,
  PromoteInput,
  PromoteOutput,
  ProposeInput,
  ProposeOutput,
  StatusInput,
  StatusOutput,
  SubmitInput,
  SubmitOutput,
  VerifyInput,
  VerifyOutput,
} from "./schemas.ts";
import { statusReport } from "./status.ts";
import { INSTRUCTIONS, TOOL_TEXT } from "./tools.ts";

export interface SilicaServerOptions {
  /** Most characters of one tool result (default 32,000). Longer results are cut, with a note. */
  maxOutput?: number;
  /**
   * The caller's label, from the transport (a token label), never from tool input. It is credited
   * only where the store allows it. A local stdio server has none.
   */
  contributor?: (ctx: ServerContext) => string | undefined;
  /**
   * The person at a local server, as they named themselves: credited only for what they submit
   * (their word), not for repairs a lookup proposes. A transport's label takes its place.
   */
  person?: string;
  /** Name and version the server reports. */
  info?: { name: string; version: string };
  /**
   * The time one call may take, in milliseconds. It is handed to the engine, which answers what
   * it could not finish with a `deadline` verdict; a call still running {@link DEADLINE_GRACE_MS}
   * after that is answered with a labelled deadline result instead of being left hanging.
   * Default: the engine's own deadline, with no backstop.
   */
  deadlineMs?: number;
  /** The grace after the deadline (default {@link DEADLINE_GRACE_MS}); for tests. */
  graceMs?: number;
  /**
   * Whether any store may be written to (decides the read-only annotations). Default: asked of
   * the engine when the server is built; a service that builds a server per request passes it.
   */
  writes?: boolean;
  /** Where one record per call goes. */
  log?: Logger;
}

/** How long after the deadline a call that has not answered is given up on. */
export const DEADLINE_GRACE_MS = 5_000;

type Result<T> = { content: Array<{ type: "text"; text: string }>; structuredContent: T };
type Failure = { isError: true; content: Array<{ type: "text"; text: string }> };

function failure(error: unknown): Failure {
  const message = oneLine(error instanceof Error ? error.message : String(error), 500);
  return {
    isError: true,
    content: [{ type: "text", text: `Silica could not do this: ${message}` }],
  };
}

/** A fitted result as data and as the same data in text. */
function reply<T>(fitted: { output: T; text: string }): Result<T> {
  return { content: [{ type: "text", text: fitted.text }], structuredContent: fitted.output };
}

/** The result as data and as the same data in text, within the size limit. */
function answer<T extends object>(output: T, max: number, lists: readonly string[]): Result<T> {
  return reply(fit(output, { max, lists }));
}

/** One result shape for one store or several. */
export function lookupOutput(result: LookupResult | CrossLookupResult) {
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
      ...(result.queries ? { queries: result.queries } : {}),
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
    ...(result.queries
      ? { queries: result.queries.map((q) => ({ store: result.store, ...q })) }
      : {}),
    capabilities: result.capabilities,
  };
}

/** What a lookup answer may lose when it is too long, least needed last in each list. */
const LOOKUP_LISTS = ["facts", "gaps", "listed", "skipped", "research", "stores", "queries"];

/**
 * A lookup answer within `max` characters (see {@link fit}). Each search's `keys` is then cut to
 * the facts and gaps the answer still holds, so no key points at a fact that was left out.
 */
export function fitLookup(
  output: ReturnType<typeof lookupOutput>,
  max: number,
): { output: ReturnType<typeof lookupOutput>; text: string } {
  const fitted = fit(output, { max, lists: LOOKUP_LISTS });
  const { queries, facts, gaps } = fitted.output;
  if (queries === undefined || fitted.output === output) return fitted;
  const held = new Set([...facts, ...gaps].map((f) => `${f.store}\n${f.key}`));
  const cut = {
    ...fitted.output,
    queries: queries.map((q) => ({
      ...q,
      keys: q.keys.filter((key) => held.has(`${q.store}\n${key}`)),
    })),
  };
  return { output: cut, text: serialise(cut) };
}

/** The target of a checked `silica_propose` input, as a propose request takes it. */
export function proposeTarget(target: {
  repo: string;
  path: string;
  ref?: string | undefined;
}): ProposeRequest["target"] {
  return {
    repo: target.repo,
    path: target.path,
    ...(target.ref !== undefined ? { ref: target.ref } : {}),
  };
}

/** The searches of a checked `silica_lookup` input, as a lookup request takes them. */
export function lookupSearch(args: {
  query?: string | undefined;
  queries?: string[] | undefined;
}): { query: string } | { queries: string[] } {
  return args.queries !== undefined ? { queries: args.queries } : { query: args.query as string };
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

export function verifyKeys(report: VerifyReport) {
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
 * Runs one call: times it, gives up on it once its deadline and the grace have passed (the answer
 * says so and what it was), turns an error into a tool error, and logs how it went.
 */
async function guarded<T extends object>(
  tool: string,
  options: SilicaServerOptions,
  work: () => Promise<T | Failure>,
): Promise<T | Failure> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const calls: Array<Promise<T | Failure | "deadline">> = [work().catch(failure)];
  const limit = options.deadlineMs;
  if (limit !== undefined) {
    calls.push(
      new Promise<"deadline">((resolve) => {
        timer = setTimeout(
          () => resolve("deadline"),
          limit + (options.graceMs ?? DEADLINE_GRACE_MS),
        );
        timer.unref();
      }),
    );
  }
  try {
    const result = await Promise.race(calls);
    const expired = result === "deadline";
    const outcome = expired ? "deadline" : "isError" in result ? "error" : "ok";
    options.log?.({ event: "tool", name: tool, outcome, ms: Date.now() - started });
    return expired ? deadlineFailure(options.deadlineMs ?? 0) : result;
  } finally {
    clearTimeout(timer);
  }
}

function deadlineFailure(ms: number): Failure {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text:
          `Deadline: this call did not finish within ${Math.round(ms / 1000)} seconds, so it was ` +
          "given up on. Nothing in it is a verdict. A change it was making may still complete; " +
          "ask again with a narrower question.",
      },
    ],
  };
}

/** The version the server reports when the caller gives none; a test keeps it equal to package.json. */
export const SERVER_VERSION = "0.1.0";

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
  const writes =
    options.writes ?? (await engine.writePolicies()).some((p) => p.policy.mode !== "disabled");
  const server = new McpServer(options.info ?? { name: "silica", version: SERVER_VERSION }, {
    instructions: INSTRUCTIONS,
  });
  const contributor = (ctx: ServerContext) => options.contributor?.(ctx);
  const deadline = options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {};

  server.registerTool(
    "silica_lookup",
    {
      ...TOOL_TEXT.silica_lookup,
      inputSchema: LookupInput,
      outputSchema: LookupOutput,
      annotations: {
        readOnlyHint: !writes,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    (args, ctx) =>
      guarded("silica_lookup", options, async () => {
        const who = contributor(ctx);
        const result = await engine.lookupAny(
          {
            ...lookupSearch(args),
            ...(args.store !== undefined ? { store: args.store } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
            ...(args.within !== undefined ? { within: args.within } : {}),
            ...(who !== undefined ? { contributor: who } : {}),
          },
          options.deadlineMs,
        );
        return reply(fitLookup(lookupOutput(result), max));
      }),
  );

  server.registerTool(
    "silica_verify",
    {
      ...TOOL_TEXT.silica_verify,
      inputSchema: VerifyInput,
      outputSchema: VerifyOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    (args) =>
      guarded("silica_verify", options, async () => {
        if ((args.keys === undefined) === (args.fact === undefined)) {
          return failure(new Error("Give exactly one of 'keys' or 'fact'."));
        }
        const storeArg = args.store !== undefined ? { store: args.store } : {};
        if (args.keys !== undefined) {
          const report = await engine.verify({ facts: args.keys, ...storeArg, ...deadline });
          return answer(verifyKeys(report), max, ["facts", "unknown"]);
        }
        const claim = await engine.checkClaim({
          ...(args.fact as NonNullable<typeof args.fact>),
          ...storeArg,
          ...deadline,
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
      }),
  );

  server.registerTool(
    "silica_submit",
    {
      ...TOOL_TEXT.silica_submit,
      inputSchema: SubmitInput,
      outputSchema: SubmitOutput,
      annotations: {
        readOnlyHint: !writes,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    (args, ctx) =>
      guarded("silica_submit", options, async () => {
        const who = contributor(ctx) ?? options.person;
        const result = await engine.submit({
          value: args.value,
          source: args.source,
          ...(args.extract !== undefined ? { extract: args.extract } : {}),
          ...(args.store !== undefined ? { store: args.store } : {}),
          ...(args.target !== undefined ? { target: args.target } : {}),
          ...(args.gapId !== undefined ? { gapId: args.gapId } : {}),
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.attestExpires !== undefined ? { attestExpires: args.attestExpires } : {}),
          ...(args.ref !== undefined ? { ref: args.ref } : {}),
          ...(args.said !== undefined ? { said: args.said } : {}),
          ...(args.tags !== undefined ? { tags: args.tags } : {}),
          ...(who !== undefined ? { contributor: who } : {}),
          ...deadline,
        });
        return answer(result, max, ["missingTerms"]);
      }),
  );

  // Offered only where the deployment lists repositories to propose to.
  if (engine.upstreamRepos > 0) {
    server.registerTool(
      "silica_propose",
      {
        ...TOOL_TEXT.silica_propose,
        inputSchema: ProposeInput,
        outputSchema: ProposeOutput,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      (args) =>
        guarded("silica_propose", options, async () => {
          const result = await engine.propose({
            fact: args.fact,
            target: proposeTarget(args.target),
            edit: args.edit,
            ...(args.store !== undefined ? { store: args.store } : {}),
            ...deadline,
          });
          return answer(result, max, ["missingTerms"]);
        }),
    );
  }

  server.registerTool(
    "silica_promote",
    {
      ...TOOL_TEXT.silica_promote,
      inputSchema: PromoteInput,
      outputSchema: PromoteOutput,
      annotations: {
        readOnlyHint: !writes,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    (args) =>
      guarded("silica_promote", options, async () => {
        const result = await engine.promote({
          fact: args.fact,
          ...(args.source !== undefined ? { source: args.source } : {}),
          ...(args.extract !== undefined ? { extract: args.extract } : {}),
          ...(args.store !== undefined ? { store: args.store } : {}),
          ...deadline,
        });
        return answer(result, max, ["missingTerms"]);
      }),
  );

  server.registerTool(
    "silica_status",
    {
      ...TOOL_TEXT.silica_status,
      inputSchema: StatusInput,
      outputSchema: StatusOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    () =>
      guarded("silica_status", options, async () =>
        answer(await statusReport(engine), max, ["stores"]),
      ),
  );

  return server;
}

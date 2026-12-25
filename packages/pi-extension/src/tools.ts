// The tools, registered with Pi against an engine that runs in this process. Their wording,
// input shapes and result shapes are the MCP server's; only the host's calling convention differs
// (a failure is thrown, a result carries its data in `details`).

import {
  DEFAULT_MAX_OUTPUT,
  fit,
  fitLookup,
  LookupInput,
  lookupOutput,
  lookupSearch,
  oneLine,
  PromoteInput,
  ProposeInput,
  proposeTarget,
  StatusInput,
  SubmitInput,
  statusReport,
  TOOL_TEXT,
  VerifyInput,
  verifyKeys,
} from "@castellotti/mcp-server";
import type { Engine } from "@castellotti/runtime";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { type TSchema, Type } from "typebox";
import * as z from "zod/v4";
import type { Settings } from "./config.ts";

/** Where the tools get their engine, and the settings in force for the call. */
export interface ToolHost {
  engine(ctx: ExtensionToolContext): Promise<Engine>;
  settings(ctx: ExtensionToolContext): Promise<Settings>;
}

/** The input schema of a tool as TypeBox, made from the one the MCP server publishes. */
function parameters(schema: z.ZodType): TSchema {
  const { $schema: _dialect, ...json } = z.toJSONSchema(schema, { io: "input" });
  return Type.Unsafe(json);
}

function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? ` (${issue.path.join(".")})` : "";
    throw new Error(`Silica could not do this: ${issue?.message ?? "invalid input"}${where}`);
  }
  return parsed.data;
}

/** What a failure of the engine says to the model: one line, with no local paths. */
function fail(error: unknown): never {
  const message = oneLine(error instanceof Error ? error.message : String(error), 500);
  throw new Error(
    message.startsWith("Silica could not") ? message : `Silica could not do this: ${message}`,
  );
}

function reply<T>(fitted: { output: T; text: string }) {
  return { content: [{ type: "text" as const, text: fitted.text }], details: fitted.output };
}

function answer<T extends object>(output: T, max: number, lists: readonly string[]) {
  return reply(fit(output, { max, lists }));
}

/** Gives up waiting when the person aborts; what the engine was doing finishes on its own. */
function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error("The call was aborted."));
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };

/**
 * Registers `silica_lookup`, `silica_verify`, `silica_submit`, `silica_propose`, `silica_promote`
 * and `silica_status`.
 * Pi takes its tools before the deployment is read, so `silica_propose` is always there; where the
 * deployment lists no repositories it says so.
 */
export function registerTools(pi: ExtensionAPI, host: ToolHost): void {
  const run = async <T>(
    ctx: ExtensionToolContext,
    work: (engine: Engine, settings: Settings, max: number) => Promise<T>,
  ): Promise<T> => {
    try {
      const [engine, settings] = await Promise.all([host.engine(ctx), host.settings(ctx)]);
      return await work(engine, settings, settings.maxOutput ?? DEFAULT_MAX_OUTPUT);
    } catch (e) {
      return fail(e);
    }
  };
  const storeOf = (settings: Settings, given: string | undefined) => {
    const store = given ?? settings.store;
    return store !== undefined ? { store } : {};
  };
  const deadlineOf = (settings: Settings) =>
    settings.deadlineMs !== undefined ? { deadlineMs: settings.deadlineMs } : {};

  pi.registerTool({
    name: "silica_lookup",
    label: "Silica lookup",
    description: TOOL_TEXT.silica_lookup.description,
    promptSnippet: "Look a fact up in the Silica knowledge store and see how far it was checked",
    parameters: parameters(LookupInput),
    // A lookup may propose a repair when a store allows writing, so it is not marked read-only.
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async execute(_id, params, signal, _update, ctx) {
      const args = parse(LookupInput, params);
      return run(ctx, async (engine, settings, max) => {
        const result = await abortable(
          engine.lookupAny(
            {
              ...lookupSearch(args),
              ...storeOf(settings, args.store),
              ...(args.limit !== undefined ? { limit: args.limit } : {}),
              ...(args.within !== undefined ? { within: args.within } : {}),
            },
            settings.deadlineMs,
          ),
          signal,
        );
        return reply(fitLookup(lookupOutput(result), max));
      });
    },
  });

  pi.registerTool({
    name: "silica_verify",
    label: "Silica verify",
    description: TOOL_TEXT.silica_verify.description,
    promptSnippet: "Check facts, or a value and its source, against their sources",
    parameters: parameters(VerifyInput),
    annotations: { ...READ_ONLY, openWorldHint: true },
    async execute(_id, params, _signal, _update, ctx) {
      const args = parse(VerifyInput, params);
      return run(ctx, async (engine, settings, max) => {
        if ((args.keys === undefined) === (args.fact === undefined)) {
          throw new Error("Give exactly one of 'keys' or 'fact'.");
        }
        const base = { ...storeOf(settings, args.store), ...deadlineOf(settings) };
        if (args.keys !== undefined) {
          const report = await engine.verify({ facts: args.keys, ...base });
          return answer(verifyKeys(report), max, ["facts", "unknown"]);
        }
        const claim = await engine.checkClaim({
          ...(args.fact as NonNullable<typeof args.fact>),
          ...base,
        });
        const { store, ...rest } = claim;
        return answer(
          {
            kind: "claim" as const,
            store,
            ok: claim.outcome === "supported",
            summary: `${claim.outcome}: ${claim.detail}`,
            claim: rest,
          },
          max,
          [],
        );
      });
    },
  });

  pi.registerTool({
    name: "silica_submit",
    label: "Silica submit",
    description: TOOL_TEXT.silica_submit.description,
    promptSnippet: "Offer a value and the source it came from to the Silica store",
    parameters: parameters(SubmitInput),
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async execute(_id, params, _signal, _update, ctx) {
      const args = parse(SubmitInput, params);
      return run(ctx, async (engine, settings, max) => {
        const result = await engine.submit({
          value: args.value,
          source: args.source,
          ...(args.extract !== undefined ? { extract: args.extract } : {}),
          ...storeOf(settings, args.store),
          ...(args.target !== undefined ? { target: args.target } : {}),
          ...(args.gapId !== undefined ? { gapId: args.gapId } : {}),
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.attestExpires !== undefined ? { attestExpires: args.attestExpires } : {}),
          ...(args.ref !== undefined ? { ref: args.ref } : {}),
          ...(args.said !== undefined ? { said: args.said } : {}),
          ...(args.tags !== undefined ? { tags: args.tags } : {}),
          ...(settings.as !== undefined ? { contributor: settings.as } : {}),
          ...deadlineOf(settings),
        });
        return answer(result, max, ["missingTerms"]);
      });
    },
  });

  pi.registerTool({
    name: "silica_propose",
    label: "Silica propose upstream",
    description: TOOL_TEXT.silica_propose.description,
    promptSnippet: "Propose a person's attested fact to the repository it is about",
    parameters: parameters(ProposeInput),
    // It writes to another repository, as a pull or merge request: never read-only, never an overwrite.
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async execute(_id, params, _signal, _update, ctx) {
      const args = parse(ProposeInput, params);
      return run(ctx, async (engine, settings, max) => {
        const result = await engine.propose({
          fact: args.fact,
          target: proposeTarget(args.target),
          edit: args.edit,
          ...storeOf(settings, args.store),
          ...deadlineOf(settings),
        });
        return answer(result, max, ["missingTerms"]);
      });
    },
  });

  pi.registerTool({
    name: "silica_promote",
    label: "Silica promote",
    description: TOOL_TEXT.silica_promote.description,
    promptSnippet: "Check a person's attested fact against its source once the source holds it",
    parameters: parameters(PromoteInput),
    // It proposes a store change for review: never read-only, never an overwrite.
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async execute(_id, params, _signal, _update, ctx) {
      const args = parse(PromoteInput, params);
      return run(ctx, async (engine, settings, max) => {
        const result = await engine.promote({
          fact: args.fact,
          ...(args.source !== undefined ? { source: args.source } : {}),
          ...(args.extract !== undefined ? { extract: args.extract } : {}),
          ...storeOf(settings, args.store),
          ...deadlineOf(settings),
        });
        return answer(result, max, ["missingTerms"]);
      });
    },
  });

  pi.registerTool({
    name: "silica_status",
    label: "Silica status",
    description: TOOL_TEXT.silica_status.description,
    promptSnippet: "Show which Silica stores exist and whether they may be written to",
    parameters: parameters(StatusInput),
    annotations: { ...READ_ONLY, openWorldHint: false },
    async execute(_id, _params, _signal, _update, ctx) {
      return run(ctx, async (engine, _settings, max) =>
        answer(await statusReport(engine), max, ["stores"]),
      );
    },
  });
}

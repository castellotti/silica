// The `hook` command: what Claude Code runs on its events (UserPromptSubmit, PostToolUse, Stop).
// It reads the event as JSON on stdin and prints at most one JSON answer on stdout. A hook must
// never get in the way: whatever goes wrong (no store, no state directory, a slow source, a bad
// input), it exits 0 with nothing printed, and `SILICA_HOOK_DEBUG=1` says why on stderr.
//
// Hooks never write to a store (the engine runs read-only) and reach the network only through the
// engine. The little they keep is under the state directory: one record per session of what the
// turn needs, and counters.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { RESEARCH_DIRECTIVE } from "@silica/core";
import { findDeployment } from "@silica/runtime";
import { EXIT, type Io, parse, runEngine, UsageError } from "./common.ts";

/** The events the command handles, as named on its command line. */
export const HOOK_EVENTS = ["user-prompt-submit", "post-tool-use", "stop"] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

/** How long the lookup of a prompt may take, and how long the whole hook may take. */
export const LOOKUP_DEADLINE_MS = 3000;
const HOOK_DEADLINE_MS = 4500;
/** The part of a prompt used as the query, and of a lookup's text put in front of the model. */
const MAX_QUERY_CHARS = 1000;
const MAX_CONTEXT_CHARS = 6000;

/** What Silica remembers of the current turn of a session. */
interface TurnRecord {
  /** A lookup said research is needed and no `silica_submit` has followed. */
  pending: boolean;
  /** The Stop hook has already sent the model back once this turn. */
  blocked: boolean;
}

/** Counts of what the hooks did, for measuring the plugin. Content-free. */
export interface HookCounters {
  /** Prompts looked up, and those that got context. */
  promptLookups: number;
  promptInjected: number;
  /** Lookups by the model that came back with a research directive. */
  researchNeeded: number;
  /** Submits made while research was pending. */
  submitsAfterDirective: number;
  /** Times the Stop hook sent the model back to research. */
  stopBlocks: number;
}

const NO_COUNTS: HookCounters = {
  promptLookups: 0,
  promptInjected: 0,
  researchNeeded: 0,
  submitsAfterDirective: 0,
  stopBlocks: 0,
};

export async function hookCommand(args: readonly string[], io: Io): Promise<number> {
  const { positionals } = parse(args);
  const event = positionals[0];
  if (positionals.length !== 1 || !HOOK_EVENTS.includes(event as HookEvent)) {
    throw new UsageError(
      `Usage: silica hook <${HOOK_EVENTS.join("|")}> (the event JSON on stdin).`,
    );
  }
  try {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(resolve, HOOK_DEADLINE_MS, undefined);
    });
    try {
      // Reading stdin is under the deadline too: a client that never closes it must not hang the hook.
      const work = (async () => {
        const input = JSON.parse((await io.stdin?.()) ?? "") as unknown;
        return handle(event as HookEvent, isRecord(input) ? input : {}, hookEnv(io.env), io);
      })();
      work.catch(() => {}); // an answer that comes after the deadline is dropped, and so is its error
      const output = await Promise.race([work, late]);
      if (output !== undefined) io.stdout(`${JSON.stringify(output)}\n`);
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    if (io.env.SILICA_HOOK_DEBUG === "1") {
      io.stderr(`silica hook: ${e instanceof Error ? e.message : String(e)}\n`);
    }
  }
  return EXIT.ok;
}

/**
 * The environment Silica reads, with what Claude Code gives a plugin's hooks filled in the way the
 * plugin's MCP server gets it: the store options, and the state directory in the plugin's data
 * directory. Values the user set themselves win.
 */
export function hookEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  const fill = (name: string, value: string | undefined) => {
    if (!out[name] && value) out[name] = value;
  };
  fill("SILICA_STORE_PATH", env.CLAUDE_PLUGIN_OPTION_STORE_PATH);
  fill("SILICA_STORE_REMOTE", env.CLAUDE_PLUGIN_OPTION_STORE_REMOTE);
  if (env.CLAUDE_PLUGIN_DATA) fill("SILICA_STATE_DIR", join(env.CLAUDE_PLUGIN_DATA, "state"));
  return out;
}

type Json = Record<string, unknown>;

function isRecord(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The answer to print for one event, or undefined to print nothing. */
export async function handle(
  event: HookEvent,
  input: Json,
  env: NodeJS.ProcessEnv,
  io: Io,
): Promise<Json | undefined> {
  const dir = env.SILICA_STATE_DIR ? join(env.SILICA_STATE_DIR, "hooks") : undefined;
  const session = typeof input.session_id === "string" ? input.session_id : "";
  if (dir === undefined || session === "") return undefined;
  switch (event) {
    case "user-prompt-submit":
      return userPrompt(input, dir, session, env, io);
    case "post-tool-use":
      return postToolUse(input, dir, session);
    case "stop":
      return stop(input, dir, session);
  }
}

/** A new turn: forget the last one, look the prompt up, and give the model what Silica found. */
async function userPrompt(
  input: Json,
  dir: string,
  session: string,
  env: NodeJS.ProcessEnv,
  io: Io,
): Promise<Json | undefined> {
  await putTurn(dir, session, { pending: false, blocked: false });
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  // A slash command is addressed to Claude Code, not to the model.
  if (prompt === "" || /^\/[\w:.-]+(\s|$)/.test(prompt)) return undefined;
  const found = await findStore(env, io);
  if (found === undefined) return undefined;
  const result = await runEngine(
    found,
    { ...io, env },
    (engine) => engine.lookupAny({ query: prompt.slice(0, MAX_QUERY_CHARS) }, LOOKUP_DEADLINE_MS),
    { readOnly: true },
  );
  await bump(dir, { promptLookups: 1 });
  // Nothing matched: say nothing, so a prompt the store has no bearing on costs no context.
  if (result.facts.length === 0 && result.gaps.length === 0) return undefined;
  await bump(dir, { promptInjected: 1 });
  return {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext:
        "Silica checked its knowledge store against this prompt before you answer. Each fact " +
        "carries a label; anything not labelled VERIFIED or ATTESTED is unverified and must be " +
        "said to be.\n\n" +
        cut(result.summary, MAX_CONTEXT_CHARS),
    },
  };
}

async function findStore(env: NodeJS.ProcessEnv, io: Io) {
  try {
    return await findDeployment({ env, cwd: io.cwd });
  } catch {
    // No store is configured: Silica has nothing to say.
    return undefined;
  }
}

/** A lookup that asked for research, or a submit that answered it, changes what the turn owes. */
async function postToolUse(input: Json, dir: string, session: string): Promise<undefined> {
  const tool = typeof input.tool_name === "string" ? (input.tool_name.split("__").pop() ?? "") : "";
  if (tool !== "silica_lookup" && tool !== "silica_submit") return undefined;
  const turn = await getTurn(dir, session);
  if (tool === "silica_lookup") {
    if (!needsResearch(input.tool_response)) return undefined;
    await putTurn(dir, session, { ...turn, pending: true });
    await bump(dir, { researchNeeded: 1 });
  } else if (turn.pending) {
    await putTurn(dir, session, { ...turn, pending: false });
    await bump(dir, { submitsAfterDirective: 1 });
  }
  return undefined;
}

/** Whether a silica_lookup result (as the client hands it to a hook) carries a research directive. */
export function needsResearch(response: unknown): boolean {
  const text = typeof response === "string" ? response : JSON.stringify(response ?? "");
  return text.includes(RESEARCH_DIRECTIVE.slice(0, 60)) || /Research needed \(/.test(text);
}

/**
 * The model is about to stop. If a lookup asked for research and nothing was submitted, send it
 * back once; never again in the turn, and never when Claude Code says a Stop hook already did.
 */
async function stop(input: Json, dir: string, session: string): Promise<Json | undefined> {
  if (input.stop_hook_active === true) return undefined;
  const turn = await getTurn(dir, session);
  if (!turn.pending || turn.blocked) return undefined;
  await putTurn(dir, session, { ...turn, blocked: true });
  await bump(dir, { stopBlocks: 1 });
  return {
    decision: "block",
    reason:
      `${RESEARCH_DIRECTIVE} (Silica asked for this when you looked the question up, and no ` +
      "silica_submit followed.)",
  };
}

function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… (cut at ${max} characters)`;
}

// The turn records and counters: small JSON files, written whole under a temporary name first.

function turnFile(dir: string, session: string): string {
  return join(dir, `turn-${session.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100)}.json`);
}

async function getTurn(dir: string, session: string): Promise<TurnRecord> {
  const none: TurnRecord = { pending: false, blocked: false };
  try {
    const v = JSON.parse(await readFile(turnFile(dir, session), "utf8")) as unknown;
    return isRecord(v) ? { pending: v.pending === true, blocked: v.blocked === true } : none;
  } catch {
    return none;
  }
}

async function putTurn(dir: string, session: string, turn: TurnRecord): Promise<void> {
  await writeJson(turnFile(dir, session), turn);
}

/** Reads the counters kept in `dir`. */
export async function readCounters(dir: string): Promise<HookCounters> {
  try {
    const v = JSON.parse(await readFile(join(dir, "counters.json"), "utf8")) as unknown;
    const counts = { ...NO_COUNTS };
    if (isRecord(v)) {
      for (const key of Object.keys(counts) as Array<keyof HookCounters>) {
        const n = v[key];
        if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) counts[key] = n;
      }
    }
    return counts;
  } catch {
    return { ...NO_COUNTS };
  }
}

async function bump(dir: string, delta: Partial<HookCounters>): Promise<void> {
  const counts = await readCounters(dir);
  for (const key of Object.keys(delta) as Array<keyof HookCounters>) {
    counts[key] += delta[key] ?? 0;
  }
  await writeJson(join(dir, "counters.json"), counts);
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(value)}\n`);
  await rename(temp, path);
}

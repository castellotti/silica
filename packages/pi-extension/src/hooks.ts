// What keeps Silica in use without the model having to remember it: the facts of the store put in
// front of the model before it answers, and a gate at the end of the turn that sends it back once
// when a lookup asked for research and nothing was submitted. Neither ever gets in the way: what
// goes wrong inside them is dropped.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RESEARCH_DIRECTIVE } from "@silica/core";

/** How long the lookup of a prompt may take. */
export const LOOKUP_DEADLINE_MS = 3000;
const MAX_QUERY_CHARS = 1000;
const MAX_CONTEXT_CHARS = 6000;

/** What Silica remembers of the current turn. */
export interface Turn {
  /** A lookup said research is needed and no `silica_submit` has followed. */
  pending: boolean;
  /** The gate has already sent the model back once this turn. */
  blocked: boolean;
}

/** Counts of what the hooks did, for measuring them. Content-free. */
export interface HookCounters {
  promptLookups: number;
  promptInjected: number;
  researchNeeded: number;
  submitsAfterDirective: number;
  gateBlocks: number;
}

export function noCounters(): HookCounters {
  return {
    promptLookups: 0,
    promptInjected: 0,
    researchNeeded: 0,
    submitsAfterDirective: 0,
    gateBlocks: 0,
  };
}

/** The facts for a prompt as text, or nothing when the store has no bearing on it. */
export type Lookup = (ctx: ExtensionContext, query: string) => Promise<string | undefined>;

const cut = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max)}\n… (cut at ${max} characters)`;

/** The text of a tool result, whatever the tool (ours, or the remote server's through MCP). */
function textOf(content: ReadonlyArray<{ type: string; text?: string }>): string {
  return content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("");
}

/** Whether a `silica_lookup` result carries a research directive. */
export function needsResearch(text: string): boolean {
  try {
    const research = (JSON.parse(text) as { research?: unknown }).research;
    if (Array.isArray(research) && research.length > 0) return true;
  } catch {
    // Not JSON: look for the directive's own words.
  }
  return text.includes(RESEARCH_DIRECTIVE.slice(0, 60));
}

/**
 * The gate: notes what each lookup and submit of the turn said, and at the end of the turn sends
 * the model back once when it owes research. Works the same for tools of this extension and for
 * those of a remote Silica server.
 */
export function registerGate(pi: ExtensionAPI, turn: Turn, counters: HookCounters): void {
  pi.on("tool_result", (event) => {
    const tool = event.toolName.split("__").pop();
    if (tool === "silica_lookup" && !event.isError) {
      if (needsResearch(textOf(event.content))) {
        turn.pending = true;
        counters.researchNeeded++;
      }
    } else if (tool === "silica_submit" && turn.pending) {
      turn.pending = false;
      counters.submitsAfterDirective++;
    }
  });
  pi.on("agent_before_settle", (event) => {
    // Only a turn that ran to its end owes anything; an abort or an error is the person's call.
    if (event.outcome !== "completed" || !turn.pending || turn.blocked) return undefined;
    turn.blocked = true;
    counters.gateBlocks++;
    return {
      continue: true,
      entries: [
        {
          type: "custom_message" as const,
          customType: "silica-research",
          display: true,
          content:
            `${RESEARCH_DIRECTIVE} (Silica asked for this when you looked the question up, and ` +
            "no silica_submit followed.)",
        },
      ],
    };
  });
}

/** Puts the store's facts in front of the model before each prompt it answers. */
export function registerInjection(
  pi: ExtensionAPI,
  turn: Turn,
  counters: HookCounters,
  lookup: Lookup,
): void {
  pi.on("before_agent_start", async (event, ctx) => {
    // A new run starts a new turn, except one that only continues a custom message.
    if (event.messageType !== "user") return undefined;
    turn.pending = false;
    turn.blocked = false;
    const query = event.prompt.trim().slice(0, MAX_QUERY_CHARS);
    if (query === "") return undefined;
    try {
      counters.promptLookups++;
      const summary = await lookup(ctx, query);
      if (summary === undefined) return undefined;
      counters.promptInjected++;
      return {
        message: {
          customType: "silica-facts",
          display: false,
          content:
            "Silica checked its knowledge store against this prompt before you answer. Each fact " +
            "carries a label; anything not labelled VERIFIED or ATTESTED is unverified and must " +
            "be said to be.\n\n" +
            cut(summary, MAX_CONTEXT_CHARS),
        },
      };
    } catch {
      return undefined;
    }
  });
}
